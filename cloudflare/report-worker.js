/**
 * Cloudflare Worker: 心理测评报告临时托管服务
 *
 * 功能：接收完整报告（HTML 或 PDF），存入 KV，返回短链接；通过短链接可查看或下载报告。
 * 保存期：7 天（604800 秒）
 *
 * 存储格式：
 * - HTML：KV 值直接为 HTML 字符串
 * - PDF ：KV 值为 JSON {"type":"pdf","body":"<base64>","filename":"..."}
 *
 * 路由：
 * - POST /store            存储报告（Content-Type: text/html | application/pdf | application/json）
 * - GET  /view/:id         查看报告（PDF 内联预览，HTML 网页展示）
 * - GET  /pdf/:id          等同 /view/:id
 * - GET  /download/:id     下载报告（PDF 附件 / HTML 文件）
 *
 * 部署步骤：
 * 1. 登录 Cloudflare Dashboard → Workers & Pages → Create a Service
 * 2. 服务名称：report-storage（任意）
 * 3. 进入该 Worker → Settings → Variables → KV Namespace Bindings
 *    → Add binding → Variable name 填 REPORTS → 选择或新建 KV Namespace
 * 4. 复制本代码粘贴到 Worker 编辑器，点击 Deploy
 * 5. 绑定自定义域名（如 report.404108.xyz），或记住 workers.dev 地址
 * 6. 把部署后的地址填到 report-sender.js 的 REPORT_STORE_URL 中
 */

const TTL = 604800; // 7 天
const MAX_BYTES = 10 * 1024 * 1024; // 单次请求体上限，防止超大报告

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '*';

    // CORS 响应头
    const corsHeaders = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // 存储报告：POST /store
    if (url.pathname === '/store' && request.method === 'POST') {
      try {
        const ctype = (request.headers.get('Content-Type') || '').toLowerCase();
        const raw = await request.text();

        if (!raw || raw.length < 20) {
          return jsonResponse({ error: '报告内容为空或过短' }, 400, corsHeaders);
        }
        if (raw.length > MAX_BYTES) {
          return jsonResponse({ error: '报告内容过大' }, 413, corsHeaders);
        }

        let type = 'html';
        let storedValue = raw;
        let filename = 'report.html';

        if (ctype.includes('application/pdf')) {
          // PDF：以 Base64 文本形式提交
          type = 'pdf';
          filename = 'report.pdf';
          storedValue = JSON.stringify({ type: 'pdf', body: raw, filename });
        } else if (ctype.includes('application/json')) {
          // JSON：{ type: 'pdf'|'html', body, filename }
          let payload;
          try {
            payload = JSON.parse(raw);
          } catch (e) {
            return jsonResponse({ error: 'JSON 格式错误' }, 400, corsHeaders);
          }
          type = payload.type === 'pdf' ? 'pdf' : 'html';
          filename = payload.filename || (type === 'pdf' ? 'report.pdf' : 'report.html');
          storedValue = type === 'pdf'
            ? JSON.stringify({ type: 'pdf', body: payload.body, filename })
            : String(payload.body || '');
        }

        if (!storedValue) {
          return jsonResponse({ error: '报告内容为空' }, 400, corsHeaders);
        }

        // 生成 8 位随机 ID（包含大小写字母和数字）
        const id = Array.from(crypto.getRandomValues(new Uint8Array(6)))
          .map(b => b.toString(36).padStart(2, '0'))
          .join('')
          .slice(0, 8);

        // 存入 KV，7 天过期
        await env.REPORTS.put(id, storedValue, { expirationTtl: TTL });

        const base = `https://${url.host}`;
        return jsonResponse({
          status: 'success',
          id,
          type,
          url: `${base}/view/${id}`,
          viewUrl: `${base}/view/${id}`,
          downloadUrl: `${base}/download/${id}`,
          message: '报告已存储'
        }, 200, corsHeaders);
      } catch (err) {
        return jsonResponse({ error: '存储失败: ' + err.message }, 500, corsHeaders);
      }
    }

    // 查看 / 下载报告：GET /view/:id | /pdf/:id | /download/:id
    const m = url.pathname.match(/^\/(view|pdf|download)\/([A-Za-z0-9]+)$/);
    if (m && request.method === 'GET') {
      const mode = m[1];
      const id = m[2];
      if (!id) return new Response('Not Found', { status: 404 });

      try {
        const raw = await env.REPORTS.get(id);
        if (!raw) {
          return new Response(`
            <!DOCTYPE html><html><head><meta charset="utf-8"><title>报告已过期</title>
            <style>body{font-family:sans-serif;text-align:center;padding:60px;color:#666}</style></head>
            <body><h1>报告已过期</h1><p>该测评报告链接已失效（7天有效期）。</p>
            <p>请返回测评页面重新提交或联系管理员。</p></body></html>
          `, { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }

        // 尝试解析为 PDF 记录
        let record = null;
        if (raw.charAt(0) === '{') {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.type === 'pdf' && parsed.body) record = parsed;
          } catch (e) {
            record = null;
          }
        }

        if (record) {
          const bytes = base64ToBytes(record.body);
          const isDownload = mode === 'download';
          return new Response(bytes, {
            headers: {
              'Content-Type': 'application/pdf',
              'Content-Disposition': (isDownload ? 'attachment' : 'inline') + '; filename="' + (record.filename || 'report.pdf') + '"',
              'Cache-Control': 'no-store',
              'Access-Control-Allow-Origin': origin,
            }
          });
        }

        // HTML 报告
        const isDownload = mode === 'download';
        return new Response(raw, {
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Disposition': isDownload ? 'attachment; filename="report.html"' : 'inline',
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': origin,
          }
        });
      } catch (err) {
        return new Response('获取报告失败: ' + err.message, { status: 500 });
      }
    }

    return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
  }
};

function base64ToBytes(b64) {
  const bin = atob(String(b64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function jsonResponse(data, status, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders
    }
  });
}

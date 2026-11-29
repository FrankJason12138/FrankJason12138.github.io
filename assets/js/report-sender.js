/**
 * 通用测评报告邮件发送模块 (ReportSender)
 * 解决大报告超出邮件服务限制的问题
 * 
 * 两种发送模式：
 * 1. send()          —— 发送精简摘要（不依赖外部服务，立即可用）
 * 2. sendFullReport() —— 发送完整报告（需要部署 report-worker.js，报告托管后邮件发链接）
 * 
 * 使用方式：
 *   <script src="/assets/js/report-sender.js"></script>
 *   await ReportSender.sendFullReport('user@example.com', '16PF测评报告', '<html>...</html>');
 */
(function() {
    'use strict';

    const API_URL = 'https://gmailsend.404108.xyz/';
    const REPORT_STORE_URL = 'https://report.404108.xyz/store'; // 部署 report-worker.js 后生效
    const TIMEOUT_MS = 15000;
    const STORE_TIMEOUT_MS = 20000;
    const MAX_RETRIES = 2;

    function sendWithTimeout(url, options, timeout) {
        const controller = new AbortController();
        const id = setTimeout(() => controller.abort(), timeout);
        return fetch(url, { ...options, signal: controller.signal })
            .finally(() => clearTimeout(id));
    }

    async function sendMailWithRetry(payload, retriesLeft) {
        try {
            const response = await sendWithTimeout(API_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }, TIMEOUT_MS);
            if (!response.ok) throw new Error('HTTP ' + response.status);
            let data = null;
            try { data = await response.json(); } catch (e) { /* ignore */ }
            if (data && data.status === 'success') return { ok: true };
            throw new Error((data && data.message) ? data.message : '邮件服务返回未知错误');
        } catch (err) {
            if (retriesLeft > 0) {
                await new Promise(r => setTimeout(r, 2000));
                return sendMailWithRetry(payload, retriesLeft - 1);
            }
            return { ok: false, error: err.message || '网络请求失败' };
        }
    }

    /**
     * 生成邮件正文外壳
     */
    function wrapBody(summaryHtml, tip) {
        return `<div style="font-family:'Microsoft YaHei',Arial,sans-serif;padding:20px;line-height:1.8;color:#333;max-width:640px;margin:auto;">
    <div style="background:#ffffff;padding:24px;border-radius:12px;border:1px solid #e5e7eb;box-shadow:0 1px 3px rgba(0,0,0,0.05);">
        ${summaryHtml}
    </div>
    ${tip ? `<div style="margin-top:20px;padding:14px 18px;background:#f0fdf4;border-radius:8px;border-left:4px solid #16a34a;color:#166534;font-size:13px;line-height:1.6;">
        <strong>提示：</strong>${tip}
    </div>` : ''}
    <hr style="border:none;border-top:1px solid #eee;margin:24px 0;">
    <p style="font-size:12px;color:#9ca3af;text-align:center;">
        本邮件由 心灵方舟 自动发送 · 测评结果仅供参考，不作为临床诊断依据
    </p>
</div>`;
    }

    /**
     * 发送精简版报告邮件
     * @param {Object} opts
     * @param {string} opts.email      收件人邮箱
     * @param {string} opts.subject    邮件主题
     * @param {string} opts.summaryHtml 精简摘要 HTML（建议 < 5KB）
     * @param {string} [opts.tip]      完整报告提示语
     * @returns {Promise<{ok:boolean, error?:string}>}
     */
    async function send(opts) {
        if (!opts || !opts.email || !opts.subject || !opts.summaryHtml) {
            return { ok: false, error: '参数不完整，需要 email、subject、summaryHtml' };
        }
        const body = wrapBody(opts.summaryHtml, opts.tip || '详细解读请返回测评页面查看，或使用页面上的"导出测评结果"功能保存完整报告。');
        return sendMailWithRetry({
            email: opts.email,
            subject: opts.subject,
            body: body
        }, MAX_RETRIES);
    }

    /**
     * 上传报告到托管服务，兼容新旧 Worker 返回格式
     * @param {string} body      报告正文
     * @param {string} mimeType  'text/html' 或 'application/pdf'
     * @param {boolean} isPdf
     * @returns {Promise<{url:string, downloadUrl?:string}|null>}
     */
    async function storeReport(body, mimeType, isPdf) {
        try {
            // PDF 走 JSON 协议，Worker 才能保留中文文件名；
            // 直接以 application/pdf 裸传会被 Worker 固定命名为 report.pdf。
            const payload = isPdf
                ? JSON.stringify({ type: 'pdf', body: body, filename: '16PF人格测评报告.pdf' })
                : body;
            const storeRes = await sendWithTimeout(REPORT_STORE_URL, {
                method: 'POST',
                headers: { 'Content-Type': isPdf ? 'application/json' : mimeType },
                body: payload
            }, STORE_TIMEOUT_MS);

            if (!storeRes.ok) {
                console.warn('[报告托管] 上传失败 HTTP', storeRes.status);
                return null;
            }
            const data = await storeRes.json();
            if (!data) return null;
            const url = data.url || data.viewUrl || (data.id ? (data.downloadUrl || (REPORT_STORE_URL.replace(/\/store\/?$/, '') + '/view/' + data.id)) : null);
            if (!url) return null;
            return { url: url, downloadUrl: data.downloadUrl || null, id: data.id || null };
        } catch (err) {
            console.warn('[报告托管] 上传失败:', err.message);
            return null;
        }
    }

    /**
     * 生成带链接按钮的邮件正文
     */
    function linkSummaryHtml(subject, url, label) {
        return `
            <h2 style="color:#006400;text-align:center;margin-bottom:16px;">${subject}</h2>
            <p style="text-align:center;font-size:15px;line-height:1.8;">
                您的测评报告已生成，请点击下方按钮查看完整报告。<br>
                <a href="${url}" style="display:inline-block;margin-top:16px;padding:12px 28px;background:#006400;color:#fff;text-decoration:none;border-radius:8px;font-weight:bold;font-size:16px;">${label || '查看完整报告'}</a>
            </p>
            <p style="text-align:center;color:#9ca3af;font-size:12px;margin-top:12px;margin-bottom:0;">链接地址：${url}</p>
        `;
    }

    /**
     * 发送完整报告邮件
     * 优先顺序：PDF 附件 → PDF 下载链接 → HTML 网页链接 → 精简摘要
     *
     * @param {string} email    收件人邮箱
     * @param {string} subject  邮件主题
     * @param {string} fullHtml 完整报告 HTML（降级用）
     * @param {{filename:string, base64:string}|null} pdf PDF 附件（可选）
     * @returns {Promise<{ok:boolean, error?:string, url?:string, format?:string}>}
     */
    async function sendFullReport(email, subject, fullHtml, pdf) {
        if (!email || !subject || !fullHtml) {
            return { ok: false, error: '参数不完整' };
        }

        // 步骤1：PDF 附件优先
        if (pdf && pdf.base64) {
            try {
                const result = await sendMailWithRetry({
                    email: email,
                    subject: subject,
                    body: wrapBody(
                        `<h2 style="color:#006400;text-align:center;margin-bottom:16px;">${subject}</h2>
                         <p style="text-align:center;font-size:15px;line-height:1.8;">完整报告已作为 PDF 附件发送，请查收邮件附件。</p>`,
                        'PDF 报告可直接保存、打印与转发；附件名：' + (pdf.filename || 'report.pdf')
                    ),
                    attachment: {
                        filename: pdf.filename || 'report.pdf',
                        content: pdf.base64
                    }
                }, MAX_RETRIES);
                if (result.ok) {
                    return { ok: true, format: 'pdf' };
                }
                console.warn('[报告邮件] PDF 附件发送失败，转为链接模式:', result.error);
            } catch (err) {
                console.warn('[报告邮件] PDF 附件发送异常，转为链接模式:', err && err.message);
            }
        }

        // 步骤2：上传 PDF 并发下载链接
        if (pdf && pdf.base64) {
            const stored = await storeReport(pdf.base64, 'application/pdf', true);
            if (stored) {
                const result = await send({
                    email: email,
                    subject: subject,
                    summaryHtml: linkSummaryHtml(subject, stored.url, '下载 PDF 报告'),
                    tip: '报告链接 7 天内有效，建议及时查看或保存。'
                });
                if (result.ok) {
                    return { ok: true, format: 'link', url: stored.url };
                }
                console.warn('[报告邮件] PDF 链接邮件发送失败，转为 HTML 模式:', result.error);
            }
        }

        // 步骤3：降级为 HTML 报告（上传完整 HTML 发网页链接）
        const storedHtml = await storeReport(fullHtml, 'text/html', false);
        if (storedHtml) {
            const result = await send({
                email: email,
                subject: subject,
                summaryHtml: linkSummaryHtml(subject, storedHtml.url, '查看完整报告'),
                tip: '报告链接 7 天内有效，建议及时查看或导出保存。'
            });
            if (result.ok) {
                return { ok: true, format: 'html', url: storedHtml.url };
            }
            console.warn('[报告邮件] HTML 链接邮件发送失败，转为精简摘要:', result.error);
        }

        // 步骤4：最终降级为精简摘要
        console.warn('[报告托管] 不可用，降级为精简摘要模式');
        const fallback = await send({
            email: email,
            subject: subject,
            summaryHtml: `<h2 style="color:#006400;text-align:center;margin-bottom:16px;">${subject}</h2>
                          <p style="font-size:15px;line-height:1.8;">您的测评报告已生成，但本次以网页报告形式发送失败。请返回测评页面使用"导出测评结果"保存完整报告。</p>`,
            tip: '如需邮件接收完整 PDF，请稍后重试或联系报告服务维护者。'
        });
        if (fallback.ok) {
            return { ok: true, format: 'summary' };
        }
        return {
            ok: false,
            error: '完整报告发送失败：报告托管服务不可用且精简摘要邮件也未能送达。\n\n临时方案：请使用页面上的"导出测评结果 (PDF)"功能保存完整报告到本地。'
        };
    }

    // 暴露到全局
    window.ReportSender = {
        send: send,
        sendFullReport: sendFullReport
    };

    console.log('=== ReportSender 模块已加载 ===');
})();

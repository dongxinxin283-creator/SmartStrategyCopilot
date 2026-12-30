/**
 * 智策 Copilot · LLM 客户端（配置 + 通信）
 * 负责：本地配置读写、直连流式 SSE、后端代理调用、超时与推理强度。
 */
(function (global) {
    'use strict';
    const AI_CONFIG_KEY = 'zhice_ai_config_v1';

    class LlmClient {
        getConfig() {
            try {
                const raw = localStorage.getItem(AI_CONFIG_KEY);
                if (raw) return JSON.parse(raw);
            } catch (e) { /* ignore */ }
            return { base_url: '', api_key: '', model: '', temperature: 0.2, reasoning_effort: '', timeout_seconds: 60 };
        }
        saveConfig(cfg) {
            try { localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(cfg || {})); } catch (e) { /* ignore */ }
        }
        isConfigured() {
            const cfg = this.getConfig();
            return !!(cfg.base_url && cfg.base_url.trim() && cfg.api_key && cfg.api_key.trim() && cfg.model && cfg.model.trim());
        }
        _apiUrl() {
            const cfg = this.getConfig();
            const base = (cfg.base_url || '').trim().replace(/\/+$/, '');
            return `${base}/chat/completions`;
        }
        async streamChat(messages, onDelta, opts = {}) {
            const cfg = this.getConfig();
            const body = {
                model: cfg.model,
                messages,
                temperature: typeof cfg.temperature === 'number' ? cfg.temperature : 0.2,
                stream: true
            };
            if (cfg.reasoning_effort) body.reasoning_effort = cfg.reasoning_effort;
            const controller = new AbortController();
            if (opts.signal) {
                if (opts.signal.aborted) controller.abort();
                else opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
            }
            const timeoutMs = (Number(cfg.timeout_seconds) || 60) * 1000;
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const resp = await fetch(this._apiUrl(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfg.api_key}` },
                body: JSON.stringify(body),
                signal: controller.signal
            }).finally(() => clearTimeout(timer));
            if (!resp.ok) throw new Error(`LLM 请求失败 HTTP ${resp.status}`);
            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed.startsWith('data:')) continue;
                    const data = trimmed.slice(5).trim();
                    if (data === '[DONE]') return;
                    try {
                        const json = JSON.parse(data);
                        const delta = json.choices && json.choices[0] && json.choices[0].delta && json.choices[0].delta.content;
                        if (delta) onDelta(delta);
                    } catch (e) { /* ignore */ }
                }
            }
        }
        async proxyChat(messages, opts = {}) {
            const body = { messages };
            if (Array.isArray(opts.tools) && opts.tools.length > 0) body.tools = opts.tools;
            if (opts.tool_choice !== undefined) body.tool_choice = opts.tool_choice;
            const resp = await fetch('/api/llm/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                signal: opts.signal
            });
            if (!resp.ok) {
                const err = await resp.json().catch(() => ({}));
                throw new Error(err.error || ('HTTP ' + resp.status));
            }
            const data = await resp.json();
            if (opts.raw) return data;
            const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
            if (!content) throw new Error('大模型返回为空');
            return content;
        }
        async chatCompletion(messages, opts = {}) {
            if (opts.useProxy) {
                const data = await this.proxyChat(messages, { ...opts, raw: true });
                const msg = data.choices && data.choices[0] && data.choices[0].message;
                if (!msg) throw new Error('大模型返回格式异常');
                return msg;
            }
            const cfg = this.getConfig();
            const body = {
                model: cfg.model,
                messages,
                temperature: typeof cfg.temperature === 'number' ? cfg.temperature : 0.2,
                stream: false
            };
            if (cfg.reasoning_effort) body.reasoning_effort = cfg.reasoning_effort;
            if (Array.isArray(opts.tools) && opts.tools.length > 0) body.tools = opts.tools;
            if (opts.tool_choice !== undefined) body.tool_choice = opts.tool_choice;
            const controller = new AbortController();
            if (opts.signal) {
                if (opts.signal.aborted) controller.abort();
                else opts.signal.addEventListener('abort', () => controller.abort(), { once: true });
            }
            const timeoutMs = (Number(cfg.timeout_seconds) || 60) * 1000;
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const resp = await fetch(this._apiUrl(), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfg.api_key}` },
                body: JSON.stringify(body),
                signal: controller.signal
            }).finally(() => clearTimeout(timer));
            if (!resp.ok) {
                const errText = await resp.text().catch(() => '');
                throw new Error(`LLM 请求失败 HTTP ${resp.status}${errText ? ': ' + errText.slice(0, 200) : ''}`);
            }
            const data = await resp.json();
            const msg = data.choices && data.choices[0] && data.choices[0].message;
            if (!msg) throw new Error('大模型返回格式异常');
            return msg;
        }
    }

    global.LlmClient = LlmClient;
})(typeof window !== 'undefined' ? window : globalThis);

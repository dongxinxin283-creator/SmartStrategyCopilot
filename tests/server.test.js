'use strict';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhice-test-'));
process.env.DATA_DIR = tmpDir;
process.env.ZHICE_API_TOKEN = 'test-secret-token';

const { server } = require('../server/server');

let baseUrl = '';

describe('Server API 鉴权与审计日志', () => {
    before(async () => {
        await new Promise(resolve => {
            server.listen(0, '127.0.0.1', () => {
                const addr = server.address();
                baseUrl = `http://127.0.0.1:${addr.port}`;
                resolve();
            });
        });
    });

    after(async () => {
        await new Promise(resolve => server.close(resolve));
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    });

    it('GET /api/health 应正常返回且标识 authEnabled=true', async () => {
        const res = await fetch(`${baseUrl}/api/health`);
        assert.equal(res.status, 200);
        const data = await res.json();
        assert.equal(data.ok, true);
        assert.equal(data.authEnabled, true);
    });

    it('受保护接口无 Token 应返回 401，携带有效 Token 应通过并记录审计日志', async () => {
        const syncPayload = {
            name: '测试航线数据集',
            timeCol: '月份',
            timeGrain: 'month',
            rows: [{ '月份': '2026-01', '航线效益': 12000 }]
        };

        const unauthRes = await fetch(`${baseUrl}/api/external/sync-dataset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(syncPayload)
        });
        assert.equal(unauthRes.status, 401);

        const authRes = await fetch(`${baseUrl}/api/external/sync-dataset`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer test-secret-token',
                'x-actor': 'etl-job'
            },
            body: JSON.stringify(syncPayload)
        });
        assert.equal(authRes.status, 200);
        const syncData = await authRes.json();
        assert.equal(syncData.ok, true);
        assert.equal(syncData.action, 'created');

        const auditRes = await fetch(`${baseUrl}/api/audit-logs`, {
            headers: { 'x-api-token': 'test-secret-token' }
        });
        assert.equal(auditRes.status, 200);
        const logs = await auditRes.json();
        assert.ok(logs.some(l => l.action === 'external_dataset_sync' && l.target === '测试航线数据集' && l.actor === 'etl-job'));
    });

    it('MCP 工具协议端点应能列出工具并执行数据集查询', async () => {
        const listRes = await fetch(`${baseUrl}/api/mcp/tools`);
        assert.equal(listRes.status, 200);
        const listData = await listRes.json();
        assert.equal(listData.protocol, 'mcp/1.0-lite');
        assert.ok(Array.isArray(listData.tools) && listData.tools.length >= 5);

        const callRes = await fetch(`${baseUrl}/api/mcp/call`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-token': 'test-secret-token'
            },
            body: JSON.stringify({ name: 'zhice.workspace.list_datasets', arguments: {} })
        });
        assert.equal(callRes.status, 200);
        const callData = await callRes.json();
        assert.equal(callData.ok, true);
        assert.ok(Array.isArray(callData.result) && callData.result.some(d => d.name === '测试航线数据集'));
    });
});

// 示例：一个最小的订单服务。工具会扫描这里的端口与 /health 路由，用于冒烟检查。
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT || 8080);
const ORDERS = new Map([['A1001', { order_id: 'A1001', status: 'paid', total: 128.5 }]]);
const send = (res, code, data, msg = '') => {
  res.writeHead(code === 200 ? 200 : 400, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ data, msg, code }));
};

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, null);

  if (req.method === 'POST' && req.url === '/v1/orders/query') {
    const body = await readJson(req);
    const order = ORDERS.get(body.order_id);
    if (!order) return send(res, 404, null, '订单不存在');
    return send(res, 200, order);
  }

  send(res, 404, null, '路由不存在');
});

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}

server.listen(PORT, () => console.log(`hello-api on :${PORT}`));

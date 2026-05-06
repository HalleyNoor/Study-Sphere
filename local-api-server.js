const http = require('http');
const { URL } = require('url');
const handler = require('./api/index');

const PORT = Number(process.env.LOCAL_API_PORT || 5050);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // Basic CORS for local frontend on another port.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  if (!url.pathname.startsWith('/api')) {
    res.statusCode = 404;
    return res.end('Not Found');
  }

  const pathValue = url.pathname.replace(/^\/api\/?/, '');
  req.query = Object.fromEntries(url.searchParams.entries());
  req.query.path = pathValue;

  res.status = (code) => {
    res.statusCode = code;
    return res;
  };

  return handler(req, res);
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`Local API server running on http://localhost:${PORT}`);
});

// Endpoint dynamique Vercel pour exposer UNIQUEMENT la configuration publique côté client (/env.local.js)
// Aucune clé API secrète ou token privé n'est jamais exposé au navigateur.
module.exports = function handler(_req, res) {
  const clientEnv = {
    BACKEND_URL: (process.env.BACKEND_URL || '').trim(),
    SUPABASE_URL: (process.env.SUPABASE_URL || 'https://xmkdtbwurwtigkdjehhz.supabase.co').trim(),
    SUPABASE_ANON_KEY: (process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inhta2R0Ynd1cnd0aWdrZGplaGh6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQzMzU2NTEsImV4cCI6MjEwOTkxMTY1MX0.Yt9RqMgyHgQIbqK7SHZRgaAgltjQELZtylqGc1kM--Y').trim()
  };

  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.status(200).send(`window.__NZEMBO_ENV__ = ${JSON.stringify(clientEnv)};`);
};

'use strict';
require('dotenv').config();
const { initializeDatabase } = require('../db');
const { runIngestion } = require('./ingest');
const { loadSources } = require('./sources');

async function main() {
  const dbUrl = process.env.DATABASE_URL || './data/tryn.db';
  const db = await initializeDatabase(dbUrl);
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.KNOWLEDGE_ALERT_CHAT_ID || process.env.TRYN_TELEGRAM_CHAT_IDS || '').split(',')[0].trim();
  let alertSender = null;
  if (token && chatId) {
    alertSender = async (text) => {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text })
      });
      if (!res.ok) throw new Error(`telegram_http_${res.status}`);
    };
  }
  const summary = await runIngestion({ db, alertSender, alertChannel: chatId });
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(summary, null, 2));
  db.close();
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('ingest failed:', err && err.message ? err.message : err);
  process.exit(1);
});

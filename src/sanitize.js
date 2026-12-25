'use strict';

const SECRETS = [
  [/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]'],
  [/bearer\s+[\w.-]+/gi, 'Bearer [token]'],
  [/(password|passwd|pwd|token|secret|api_?key|authorization)\s*[:=]\s*[^\s,;]+/gi, '[secret]'],
  [/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]'],
  [/\b\d{13,19}\b/g, '[card]'],
];

const clean = (value, max) =>
  SECRETS.reduce((text, [pattern, label]) => text.replace(pattern, label), String(value)).slice(0, max);

/** Literals become `?`: what was asked, never for whom. */
const cleanSql = (sql, max = 600) =>
  String(sql)
    .replace(/'(?:[^'\\]|\\.|'')*'/g, '?')
    .replace(/"(?:[^"\\]|\\.)*@(?:[^"\\]|\\.)*"/g, '?')
    .replace(/(?<![\w$.])\d+(\.\d+)?/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

module.exports = { clean, cleanSql };

'use strict';
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const STORE_DIR = path.resolve(process.env.CREDENTIAL_DIR || path.join(ROOT, 'data', 'credentials'));
const cache = new Map();
function fileFor(name) { if (!/^[A-Z0-9_]+$/.test(name)) throw new Error(`不安全的憑證名稱: ${name}`); return path.join(STORE_DIR, `${name.toLowerCase().replace(/_/g, '-')}.dpapi`); }
function ps(script, input) { const r = spawnSync('powershell.exe', ['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command',script], { input: `${String(input)}\n`, encoding:'utf8', windowsHide:true, timeout: 8000 }); if (r.error) throw new Error(`Credential helper failed: ${r.error.code || 'unknown'}`); if (r.status !== 0) throw new Error('DPAPI credential operation failed'); return String(r.stdout || '').trim(); }
function protect(secret) { return ps('$v=[Console]::In.ReadToEnd();Add-Type -AssemblyName System.Security;$b=[Text.Encoding]::UTF8.GetBytes($v);[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))', secret); }
function unprotect(value) { return ps('$v=[Console]::In.ReadToEnd().Trim();Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String($v);[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))', value); }
function saveSecret(name, value) { if (!value) throw new Error(`不可保存空白憑證: ${name}`); fs.mkdirSync(STORE_DIR,{recursive:true}); const target=fileFor(name), temp=`${target}.${process.pid}.tmp`; fs.writeFileSync(temp, `${protect(value)}\n`, 'utf8'); fs.renameSync(temp,target); cache.set(name,value); return target; }
function getSecret(name, {required=false,migrate=true}={}) { if(cache.has(name)) return cache.get(name); if(process.env.CREDENTIALS_PRELOADED==='true'){const v=process.env[name]||'';if(required&&!v)throw new Error(`缺少憑證 ${name}`);cache.set(name,v);return v;} const target=fileFor(name); if(fs.existsSync(target)){const v=unprotect(fs.readFileSync(target,'utf8'));cache.set(name,v);return v;} const env=process.env[name]; if(env){if(migrate && String(process.env.AUTO_MIGRATE_CREDENTIALS||'true').toLowerCase()!=='false'){try{saveSecret(name,env)}catch(e){console.warn(`[secret] DPAPI 建立失敗：${e.message}`)}} cache.set(name,env); return env;} if(required) throw new Error(`缺少憑證 ${name}`); return ''; }
function hasSecret(name){return fs.existsSync(fileFor(name))||!!process.env[name];}
module.exports={getSecret,saveSecret,hasSecret,fileFor,STORE_DIR};

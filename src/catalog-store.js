'use strict';
// 已通过索引校验的目录进入暂存区，复核后整体切换。保留校验清单，支持离线检查。
const fs = require('node:fs');
const path = require('node:path');
const { computeIntegrity, verifyIntegrity } = require('./marketplace-integrity');
const RECEIPT = '.apicode-install.json';
const DISABLED = '.apicode-disabled';

function safeName(name) {
  return typeof name==='string' && /^[\p{L}\d_][\p{L}\d_.-]{0,127}$/u.test(name) &&
    !name.endsWith('.') && !/^(?:nul|aux|prn|con|com\d|lpt\d)(?:\.|$)/i.test(name);
}

function safeFile(file) {
  if (typeof file!=='string' || /[\\:\0]/.test(file) || file.length>512) return false;
  return file.split('/').every(p=>p && p!=='.' && p!=='..' && !/[. ]$/.test(p) &&
    ![RECEIPT,DISABLED,'__proto__'].includes(p.toLowerCase()));
}

function receipt(dir) {
  const file=path.join(dir,RECEIPT);
  if (!fs.existsSync(file)) return null;
  if (fs.lstatSync(file).isSymbolicLink()) throw Error('安装清单不能是链接');
  return JSON.parse(fs.readFileSync(file,'utf8'));
}

function verify(dir, type, name) {
  try {
    if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) throw Error('找不到已安装的目录，或目录为链接');
    const meta=receipt(dir);
    if (!meta || meta.type!==type || meta.name!==name || !safeName(meta.name))
      throw Error('没有匹配的安装清单，请检查安装来源与作用域');
    if (!Array.isArray(meta.files) || !meta.files.length || !meta.files.every(safeFile) ||
        !meta.files.includes(type==='skill'?'SKILL.md':'apicode-plugin.json'))
      throw Error('无效的文件清单');
    const buffers=Object.create(null);
    function walk(rel) {
      for (const item of fs.readdirSync(path.join(dir,rel),{withFileTypes:true})) {
        const file=rel?rel+'/'+item.name:item.name;
        if (item.isSymbolicLink()) throw Error('安装目录包含链接 '+file);
        if (file===RECEIPT || (type==='skill' && file===DISABLED && item.isFile())) continue;
        if (item.isDirectory()) { walk(file); continue; }
        if (!item.isFile() || !meta.files.includes(file)) throw Error('安装目录有额外文件 '+file);
        const full=path.join(dir,file);
        if (fs.statSync(full).size>2*1024*1024) throw Error('文件过大 '+file);
        buffers[file]=fs.readFileSync(full);
      }
    }
    walk('');
    const check=verifyIntegrity(meta,buffers);
    if (!check.ok) throw Error(check.errors.join('；'));
    return {ok:true,name,type,version:meta.version,source:meta.source,checked:meta.files.length,dir};
  } catch (err) { return {ok:false,error:err.message}; }
}

function compareVersion(a,b) {
  if (a===b) return 0;
  const numbers=v=>/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null;
  const x=numbers(a), y=numbers(b);
  if (!x || !y) throw Error('升级需要 x.y.z 格式的版本号');
  return x[0]-y[0] || x[1]-y[1] || x[2]-y[2];
}

function install(dest, item, type, downloaded, opts) {
  if (!safeName(item.name) || !Object.keys(downloaded).every(safeFile)) throw Error('无效的安装路径');
  const parent=path.dirname(dest);
  fs.mkdirSync(parent,{recursive:true});
  if (path.basename(dest)!==item.name || fs.lstatSync(parent).isSymbolicLink()) throw Error('安装目录不匹配或是链接');
  const exists=fs.existsSync(dest);
  if (opts.upgrade && !exists) throw Error('此作用域尚未安装 '+item.name);
  const prior=exists ? verify(dest,type,item.name) : null;
  if (prior && !prior.ok) throw Error('现有目录未经校验或有本地修改，已保留原文件。'+prior.error);
  if (prior && compareVersion(item.version||'',prior.version||'')<0) throw Error('市场版本低于已安装版本，拒绝降级');
  const dir=fs.mkdtempSync(path.join(parent,'.apicode-stage-'));
  const next=path.join(dir,'next'), old=path.join(dir,'old');
  let keep=false;
  try {
    for (const [file,bytes] of Object.entries(downloaded)) {
      const target=path.join(next,file);
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.writeFileSync(target,bytes,{flag:'wx'});
    }
    const meta={type,name:item.name,version:item.version||'',source:opts.bundled?'bundled':'marketplace',
      files:Object.keys(downloaded),integrity:item.integrity || computeIntegrity(Object.entries(downloaded).map(([rel,content])=>({rel,content})))};
    fs.writeFileSync(path.join(next,RECEIPT),JSON.stringify(meta,null,2)+'\n',{flag:'wx'});
    if (type==='skill' && exists && fs.existsSync(path.join(dest,DISABLED)))
      fs.writeFileSync(path.join(next,DISABLED),'');
    const check=verify(next,type,item.name);
    if (!check.ok) throw Error('暂存复核失败 '+check.error);
    if (exists) fs.renameSync(dest,old);
    try { fs.renameSync(next,dest); }
    catch (error) {
      if (exists) {
        try { fs.renameSync(old,dest); }
        catch { keep=true; throw Error('切换失败，原版本已保留在 '+old); }
      }
      throw error;
    }
    return {ok:true,dir:dest,previousVersion:prior?.version,installed:[{name:item.name,dir:dest}],targetRoot:parent};
  } finally {
    if (!keep) fs.rmSync(dir,{recursive:true,force:true});
  }
}

function setSkillEnabled(dir,enabled) {
  if (!fs.existsSync(path.join(dir,'SKILL.md')) || fs.lstatSync(dir).isSymbolicLink())
    return {ok:false,error:'当前作用域未安装此技能'};
  const file=path.join(dir,DISABLED);
  if (enabled) fs.rmSync(file,{force:true});
  else if (!fs.existsSync(file)) fs.writeFileSync(file,'',{flag:'wx'});
  return {ok:true,enabled};
}

module.exports={safeFile,safeName,verify,install,receipt,setSkillEnabled,DISABLED,RECEIPT};

export const CONTROL_PANEL_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PromptX 设置</title>
<style>
:root{color-scheme:light;--ink:#17252b;--muted:#617179;--line:#d9e1e2;--accent:#087e75;--bg:#f3f7f6}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 "Segoe UI",sans-serif}.wrap{max-width:780px;margin:44px auto;padding:0 20px}.card{background:white;border:1px solid var(--line);border-radius:16px;padding:26px;margin:16px 0;box-shadow:0 8px 30px #213b4210}h1{font-size:25px;margin:0 0 4px}.sub,.hint{color:var(--muted)}h2{font-size:17px;margin:0 0 16px}.row{display:flex;align-items:center;justify-content:space-between;gap:18px}.toggle{width:50px;height:28px;appearance:none;background:#bdc8ca;border-radius:20px;position:relative;cursor:pointer;transition:.15s}.toggle:checked{background:var(--accent)}.toggle:after{content:"";position:absolute;width:22px;height:22px;left:3px;top:3px;background:white;border-radius:50%;transition:.15s}.toggle:checked:after{left:25px}.field{margin:15px 0}.field label{display:block;font-weight:600;margin-bottom:6px}input,select{width:100%;padding:10px 12px;border:1px solid #c5d1d3;border-radius:8px;background:white;color:var(--ink);font:inherit}input:focus,select:focus{outline:2px solid #087e7540;border-color:var(--accent)}.mode{display:flex;gap:14px;flex-wrap:wrap}.mode label{font-weight:400;border:1px solid var(--line);padding:10px 12px;border-radius:8px;cursor:pointer}.mode input{width:auto}.buttons{display:flex;gap:10px;margin-top:20px}button{border:0;border-radius:8px;padding:10px 15px;font:600 14px inherit;cursor:pointer;background:var(--accent);color:white}button.secondary{background:#e8efee;color:var(--ink)}.status{padding:10px 12px;border-radius:8px;background:#eef4f3;margin-top:12px}.status.error{background:#fff0ed;color:#9b3020}.clients{display:flex;gap:8px;flex-wrap:wrap}.badge{background:#e5f4f0;color:#12695e;border-radius:99px;padding:4px 10px;font-size:13px}.hidden{display:none}.hint{font-size:13px}.warning{color:#745415;background:#fff8df;padding:11px 13px;border-radius:8px;font-size:13px}
</style></head><body><main class="wrap">
<header><h1>PromptX</h1><div class="sub">发送前改写控制台</div></header>
<section class="card"><div class="row"><div><h2 style="margin-bottom:2px">自动优化</h2><div class="hint">关闭后恢复客户端原模型地址，pi 输入直接放行。</div></div><input id="enabled" class="toggle" type="checkbox" aria-label="启用自动优化"></div><div id="status" class="status">正在读取设置…</div></section>
<section class="card"><h2>改写模型</h2><div class="mode"><label><input type="radio" name="mode" value="client"> 复用当前客户端的模型和认证</label><label><input type="radio" name="mode" value="custom"> 单独配置改写模型</label></div>
<div id="custom" class="hidden"><div class="field"><label for="protocol">接口类型</label><select id="protocol"><option value="responses">OpenAI Responses</option><option value="chat">OpenAI Chat Completions</option><option value="anthropic">Anthropic Messages</option></select></div>
<div class="field"><label for="baseUrl">模型服务地址</label><input id="baseUrl" type="url" placeholder="https://模型平台/v1"></div>
<div class="field"><label for="model">模型名称</label><input id="model" autocomplete="off" placeholder="例如 gpt-... 或 claude-..."></div>
<div class="field"><label for="apiKey">API Key</label><input id="apiKey" type="password" autocomplete="new-password" placeholder="未修改则保留已保存的 Key"></div>
<label class="hint"><input id="clearKey" type="checkbox" style="width:auto"> 清除已保存的 Key</label>
<p class="hint">Key 使用 Windows 当前账户的 DPAPI 加密后保存。测试按钮会发送一条固定示例提示词到所选模型，可能产生一次模型调用。</p></div>
<div class="buttons"><button id="save">保存设置</button><button id="test" class="secondary">测试改写模型</button></div><div id="result" class="status hidden"></div></section>
<section class="card"><h2>客户端管理</h2><div id="clients" class="clients"></div><p class="hint">开关自动保存。总开关关闭时保留各客户端的选择。切换后请重开对应的 Codex 或 Claude Code 以加载新地址。</p></section>
</main><script>
const root=location.pathname.replace(/\\/ui\\/?$/,'');const $=id=>document.getElementById(id);let hasKey=false;
function mode(){return document.querySelector('input[name="mode"]:checked')?.value||'client'}
function showResult(text,error=false){const e=$('result');e.textContent=text;e.classList.remove('hidden','error');if(error)e.classList.add('error')}
function refreshMode(){ $('custom').classList.toggle('hidden',mode()!=='custom') }
document.querySelectorAll('input[name="mode"]').forEach(e=>e.addEventListener('change',refreshMode));
async function request(path,options={}){const r=await fetch(root+path,{...options,headers:{'content-type':'application/json',...(options.headers||{})}});const data=await r.json();if(!r.ok)throw new Error(data.error||'请求失败');return data}
function switches(data){
  $('enabled').checked=data.enabled;
  $('clients').replaceChildren(...Object.entries({codex:'Codex',claude:'Claude Code',pi:'Pi'}).map(([key,name])=>{
    const label=document.createElement('label'), box=document.createElement('input');
    label.className='badge row';box.type='checkbox';box.className='toggle';
    box.disabled=!data.clients.includes(key);box.checked=!box.disabled&&data.clientEnabled[key];
    label.append(name+(box.disabled?' · 未检测到':data.pendingEnable.includes(key)?' · 接入失败':''),box);
    box.onchange=()=>toggle(box,{clientEnabled:{[key]:box.checked}});
    return label;
  }));
  $('status').textContent=data.message;
}
async function toggle(box,patch){
  box.disabled=true;
  try{switches(await request('/control/settings',{method:'POST',body:JSON.stringify(patch)}))}
  catch(e){box.checked=!box.checked;showResult(e.message,true)}
  finally{box.disabled=false}
}
async function load(){try{const data=await request('/control/settings');switches(data);document.querySelector('input[name="mode"][value="'+data.optimizer.mode+'"]').checked=true;$('protocol').value=data.optimizer.protocol;$('baseUrl').value=data.optimizer.baseUrl;$('model').value=data.optimizer.model;hasKey=data.optimizer.hasApiKey;$('apiKey').placeholder=hasKey?'已加密保存；输入新 Key 可替换':'请输入 API Key';refreshMode()}catch(e){$('status').textContent=e.message;$('status').classList.add('error')}}
async function save(){const payload={enabled:$('enabled').checked,optimizer:{mode:mode(),protocol:$('protocol').value,baseUrl:$('baseUrl').value,model:$('model').value,apiKey:$('apiKey').value,clearApiKey:$('clearKey').checked}};const data=await request('/control/settings',{method:'POST',body:JSON.stringify(payload)});$('apiKey').value='';$('clearKey').checked=false;showResult(data.message);await load()}
$('save').addEventListener('click',async()=>{try{await save()}catch(e){showResult(e.message,true)}});$('enabled').addEventListener('change',()=>toggle($('enabled'),{enabled:$('enabled').checked}));
$('test').addEventListener('click',async()=>{try{if(mode()==='custom'&&$('apiKey').value)await save();else if(mode()==='custom'&&!hasKey)throw new Error('请先填写 API Key 并保存');else if(mode()==='client')throw new Error('复用模式会在真实客户端请求中测试；可切换为单独配置后测试');const d=await request('/control/test-model',{method:'POST',body:'{}'});showResult('测试成功：'+d.model+'，改写结果：'+d.optimized_prompt)}catch(e){showResult(e.message,true)}});
load();
</script></body></html>`;

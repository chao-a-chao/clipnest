#!/usr/bin/env node
// node scripts/soak-report.mjs <原始探针目录> <新报告目录>
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const roles=['host','panel','WebContent','GPU','Networking'];
const labels=['常驻','面板','网页','GPU','网络'];
const round=n=>Math.round(n*1000)/1000;
const delta=(last,first)=>round(last.t-first.t);

/** 只对相邻的同一进程计算单核 CPU 百分比，刚启动的进程留空。 */
function cpu(row,prev,key) {
  if (!row?.[key] || row[key].pid!==prev?.[key]?.pid || row.t<=prev.t) return null;
  const diff=row[key].cpu_s-prev[key].cpu_s;
  return diff>=0?round(100*diff/(row.t-prev.t)):null;
}

/** 按角色汇总一个连续采样区间。起始帧用于差分，进程变化时不拼接累计时间。 */
function stats(rows) {
  const result={};
  for (const key of roles) {
    const points=rows.map(r=>r[key]).filter(Boolean);
    if (!points.length) continue;
    const first=points[0], last=points.at(-1);
    const contiguous=points.length===rows.length && points.every(p=>p.pid===first.pid);
    result[key]={
      pid:contiguous?first.pid:null, samples:points.length,
      rssStart:first.rss, rssMax:Math.max(...points.map(p=>p.rss)), rssEnd:last.rss,
      physicalStart:first.footprint, physicalMax:Math.max(...points.map(p=>p.footprint)), physicalEnd:last.footprint,
      cpu:contiguous?cpu(rows.at(-1),rows[0],key):null,
      cpuSeconds:contiguous?round(last.cpu_s-first.cpu_s):null
    };
  }
  return result;
}

/** 按单调时钟确定有效开窗下界，另外检查墙钟、焦点、页面活动、进程变更和关窗回收。 */
export function analyze(rows,log) {
  const issues=[];
  const start=rows.findIndex(r=>r.phase==='open');
  if (start<0) throw Error('无开窗帧，无法计算开窗时长');
  const closed=rows.findIndex(r=>r.phase==='closed');
  const series=rows.slice(start,closed<0?undefined:closed);
  const first=series[0], last=series.at(-1), end=rows.at(-1);
  const seconds=delta(last,first);
  const maxGap=Math.max(...series.slice(1).map((row,i)=>delta(row,series[i])),0);
  const clockSlip=Math.max(...rows.map(r=>Math.abs(r.utc-rows[0].utc-(r.t-rows[0].t))));
  if(seconds<3600) issues.push('连续开窗样本不足一小时');
  if(maxGap>20 || clockSlip>2) issues.push('存在超过两倍采样间隔的空段或时钟偏差超过两秒');
  if(closed<0 || end.phase!=='end') issues.push('缺少收起或结束帧');
  if(rows.some(r=>r.host?.pid!==first.host.pid) || roles.some(key=>series.some(r=>!r[key] || r[key].pid!==first[key]?.pid))) {
    issues.push('同一常驻或持续开窗进程 PID 不完整');
  }
  if(rows.some(r=>r.db[0]>100) || end.db[0]!==100) issues.push('历史超过 100 条或结束时没有保留 100 条');
  if(end.db[1]!==6950) issues.push('末次历史编号与本次 6950 次计划写入不一致，需核对丢失或重复');
  const rounds=rows.filter(r=>r.phase==='cycle_open');
  const cycles=rounds.filter(r=> {
    const next=rows[rows.indexOf(r)+1];
    return next?.phase==='cycle_closed' && next.block===r.block && roles.every(k=>r[k]) && !roles.slice(1).some(k=>next[k]);
  }).length;
  if(cycles!==18 || rounds.length!==18 || (closed>=0 && roles.slice(1).some(k=>rows[closed][k]))) issues.push('未完整验证首次收起及 18 轮开关');
  const blocks=[];
  for(let n=1;n<=6;n++) {
    const copy=series.filter(r=>r.phase==='copy' && r.block===n);
    const rest=series.filter(r=>r.phase==='rest' && r.block===n);
    if (!copy.length || !rest.length) { issues.push('第 '+n+' 轮缺少写入或停写样本'); continue; }
    const prev=series[series.indexOf(copy[0])-1];
    const copySeconds=delta(copy.at(-1),prev),restSeconds=delta(rest.at(-1),copy.at(-1));
    if(copySeconds<479.9 || restSeconds<119.9) issues.push('第 '+n+' 轮时长不足');
    blocks.push({n,copySeconds,restSeconds,lastId:rest.at(-1).db[1],ids:rest.at(-1).db[1]-prev.db[1],
      copy:stats([prev,...copy]),rest:stats([copy.at(-1),...rest])});
  }
  const lines=log.split(/\r?\n/);
  const windows=lines.filter(s=>s.startsWith('WINDOW '));
  const all=lines.filter(s=>s.startsWith('PROBE ')).map(s=>JSON.parse(s.slice(6)));
  const page=all.filter(p=>p.pid===first.panel.pid).map(p=>p.values);
  const max=i=>Math.max(0,...page.map(v=>v[i]));
  const probes={windows:windows.length,count:page.length,hidden:page.filter(v=>v[0]).length,
    focused:all.filter(p=>p.focused).length,firstId:page[0]?.[2],lastId:page.at(-1)?.[2],
    historyMax:max(1),cardsMax:max(3),nodesMax:max(4),watchedMax:max(5),pendingMax:max(6),thumbnailsMax:max(7)};
  if(windows.length!==1+cycles || windows.some(s=>s!=='WINDOW visible=true key=false opacity=0') || probes.focused) {
    issues.push('窗口数量、透明度或焦点异常');
  }
  if (probes.historyMax>100 || probes.thumbnailsMax>12) issues.push('网页历史或缩略图缓存超过上限');
  // 测试不会滚动，观察目标不能多于首批卡片。仅看最后一次编号可能掩盖中途停止刷新的整轮。
  if(page.some(v=>v[5]>v[3] || v[6]>v[5])) issues.push('存在超出当前页面卡片的图片引用');
  for(const block of blocks) {
    if(block.ids!==1080) issues.push('第 '+block.n+' 轮历史增量与 1080 次计划写入不符');
    if(!page.some(v=>v[2]===block.lastId && v[1]===100 && v[3]===16)) {
      issues.push('第 '+block.n+' 轮没有观察到页面刷新至停写末值');
    }
  }
  if(page.length<series.length-1 || probes.lastId!==last.db[1] || rounds.some(r=>!all.some(p=>p.pid===r.panel?.pid))) {
    issues.push('页面探针缺失或最终列表未追上历史库');
  }
  const phases={};
  for(const name of ['background_idle','background_copy','final_copy','final_idle']) {
    const group=rows.filter(r=>r.phase===name);
    if(group.length) {
      const before=rows[rows.indexOf(group[0])-1];
      phases[name]={seconds:delta(group.at(-1),before),...stats([before,...group]).host};
    }
  }
  const cycleStats=Object.fromEntries(roles.slice(1).map(role=>[role, {
    sampled:rounds.filter(r=>r[role]).length,
    rssMax:Math.max(0,...rounds.map(r=>r[role]?.rss||0)),
    physicalMax:Math.max(0,...rounds.map(r=>r[role]?.footprint||0)),
    avgCpuSeconds:round(rounds.reduce((sum,r)=>sum+(r[role]?.cpu_s||0),0)/Math.max(1,rounds.length))
  }]));
  return {issues,seconds,wallSeconds:round(last.utc-first.utc),maxGap,clockSlip:round(clockSlip),
    started:new Date(first.utc*1000).toISOString(),lastOpen:new Date(last.utc*1000).toISOString(),
    total:delta(end,rows[0]),frames:rows.length,openFrames:series.length,open:stats(series),
    phases,blocks,cycles,cycleStats,cycleHost:closed>=0 && rounds.length?stats(rows.slice(closed,rows.indexOf(rounds.at(-1))+2)).host:null,
    historyEnd:end.db,probes};
}

/** 输出可逐行复核的 CSV，每个角色单独一行。无可比较区间时不填 CPU 速率。 */
export function toCsv(rows) {
  const lines=['utc,seconds,phase,block,role,pid,rss_mib,phys_footprint_mib,cpu_seconds,cpu_percent_one_core'];
  rows.forEach((r,i)=>{
    for(const key of roles) {
      const p=r[key];
      if(p) lines.push([new Date(r.utc*1000).toISOString(),r.t,r.phase,r.block,key,p.pid,p.rss,p.footprint,p.cpu_s,cpu(r,rows[i-1],key)].join(','));
    }
  });
  return lines.join('\n')+'\n';
}

/** 绘制主窗口连续观察期。各曲线使用同一纵轴，断掉的 PID 或首帧没有 CPU 值。 */
function plot(rows,metric) {
  const width=960,base=232;
  const values=roles.map(k=>rows.map((r,i)=>metric==='cpu'?cpu(r,rows[i-1],k):r[k]?.[metric]));
  const ceiling=Math.max(1,Math.ceil(Math.max(...values.flat().filter(Number.isFinite))*1.05));
  const duration=Math.max(1,delta(rows.at(-1),rows[0]));
  const x=r=>round(60+delta(r,rows[0])/duration*width);
  const y=v=>round(base-210*v/ceiling);
  const grid=Array.from({length:5},(_,i)=>{
    const value=round(i*ceiling/4);
    return `<path d="M60 ${y(value)}h960" stroke="#dfe6ef"/><text x="50" y="${y(value)+5}" text-anchor="end">${value}</text>`;
  });
  const steps=rows.flatMap((r,i)=>{
    const prev=rows[i-1];
    if(!prev) return [];
    if(r.phase==='rest') return [`<rect x="${x(prev)}" y="22" width="${x(r)-x(prev)}" height="210" fill="#e8edf4"/>`];
    if(r.block!==prev.block) return [`<text x="${x(prev)}" y="257">${Math.round((prev.t-rows[0].t)/60)} 分</text>`];
    return [];
  });
  const curves=values.map((points,id)=>{
    const d=points.map((v,i)=>Number.isFinite(v)?(Number.isFinite(points[i-1])?'L':'M')+x(rows[i])+' '+y(v):'').join('');
    return `<path class="s${id}" fill="none" stroke-width="1.9" d="${d}"/>`;
  });
  return `<svg aria-label="${metric}" viewBox="0 0 1040 266">${[...steps,...grid,...curves].join('')}</svg>`;
}

/** 生成本地静态报告，所有数据直接由本次样本计算，避免用一次峰值判断是否持续增长。 */
function report(rows,result) {
  const r=result, p=r.probes;
  const series=rows.filter(f=>['open','copy','rest'].includes(f.phase));
  const values=(a,b,c)=>[a,b,c].map(n=>n?.toFixed(1)??'—').join(' / ');
  const table=(heads,body)=>'<div class="scroll"><table><thead><tr>'+heads.map(h=>'<th>'+h+'</th>').join('')+
    '</tr></thead><tbody>'+body.map(cells=>'<tr>'+cells.map(cell=>'<td>'+(cell??'—')+'</td>').join('')+'</tr>').join('')+'</tbody></table></div>';
  const overview=(label,s)=>[label,s.pid,values(s.rssStart,s.rssMax,s.rssEnd),
    values(s.physicalStart,s.physicalMax,s.physicalEnd),s.cpuSeconds,s.cpu];
  const head=['进程','PID','RSS 起 / 峰 / 末','物理占用 起 / 峰 / 末','CPU 秒','平均单核 %'];
  const legend=labels.map((label,i)=>`<span class="s${i}">● ${label}</span>`).join(' ');
  const names={background_idle:'开窗前空闲',background_copy:'开窗前复制',final_copy:'关窗后复制',final_idle:'关窗后空闲'};
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ClipNest · macOS 进程长测</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;background:#f4f6fa;color:#172741;max-width:1120px;padding:38px 20px 64px;font:15px/1.65 -apple-system,"Segoe UI",sans-serif;font-variant-numeric:tabular-nums}
h1{font-size:32px;letter-spacing:-.7px;margin:4px 0}h2{font-size:20px;margin:0 0 6px}p{color:#50617a;margin:6px 0 14px}
article{background:white;padding:22px 25px;margin:18px 0;border:1px solid #e0e6ed;border-radius:16px}
.scroll{overflow-x:auto}table{border-spacing:0;width:100%;white-space:nowrap}th,td{text-align:right;padding:9px 10px;border-bottom:1px solid #eef1f5}th{font-weight:600;background:#f7f9fc;font-size:13px}th:first-child,td:first-child{text-align:left}
summary{cursor:pointer;padding:10px 0;font-weight:600}svg{width:100%;display:block}text{font-size:14px;fill:#586986}
.s0{color:#098177;stroke:#098177}.s1{color:#7c45ca;stroke:#7c45ca}.s2{color:#1564d6;stroke:#1564d6}.s3{color:#c66512;stroke:#c66512}.s4{color:#a9326c;stroke:#a9326c}
span{display:inline-block;margin-right:18px;font-weight:600}b{color:#2457ad}.alert{color:#963719}
</style><body>
<b>ClipNest &nbsp; / &nbsp; macOS · 隔离实例</b><h1>剪贴板面板持续运行记录</h1>
<p>${r.started} 至 ${r.lastOpen} · UTC · 全程 ${r.total} 秒，连续开窗下界 ${r.seconds} 秒，另测 ${r.cycles} 次开关</p>
<article><h2>${r.issues.length?'观测有缺口':'采样完整性检查通过'}</h2>
${r.issues.map(s=>'<p class="alert">'+s+'</p>').join('')}
<p>独立数据目录与命名剪贴板，禁用托盘图标、全局快捷键和窗口激活。透明窗口位于后方，测试副本强制刷新剪贴板列表。共有 ${p.windows} 个窗口状态记录，所有面板共 ${p.focused} 次探针报告聚焦。连续开窗阶段网页报告隐藏 ${p.hidden} / ${p.count} 次。此项不代表前台可见绘制开销或原包托盘的内存。</p>
<p>连续开窗 ${r.openFrames} 帧，最大采样间隔 ${r.maxGap} 秒，墙钟与单调时钟最大偏差 ${r.clockSlip} 秒。最终历史 ${r.historyEnd[0]} 条，末编号 ${r.historyEnd[1]}，其中图片 ${r.historyEnd[2]} 张。网页列表编号从 ${p.firstId} 到 ${p.lastId}，最多 ${p.historyMax} 条。卡片、DOM 元素、观察图片、待加载图片和缩略图缓存的采样峰值分别为 ${p.cardsMax}、${p.nodesMax}、${p.watchedMax}、${p.pendingMax}、${p.thumbnailsMax}。</p></article>
<article><h2>持续开窗 · 五类进程</h2>
<p>内存单位 MiB。RSS 取自 ps，包含共享映射。系统物理占用取自 ri_phys_footprint。两者分列，不能加总当作独占内存。CPU 按同 PID 的累计秒数差除以时间差，100% 表示一个逻辑核心。</p>
${table(head,roles.flatMap((k,i)=>r.open[k]?[overview(labels[i],r.open[k])]:[]))}
<p style="margin-top:18px">${legend} 灰底为停写</p>
${[['rss','RSS · MiB'],['footprint','物理占用 · MiB'],['cpu','CPU · 单核百分比']].map(([key,title])=>
  '<details '+(key==='rss'?'open':'')+'><summary>'+title+'</summary>'+plot(series,key)+'</details>').join('')}</article>
<article><h2>六轮相同负载 · 停写末值</h2>
<p>计划每轮写入 8 分钟，停写 2 分钟。每格为 RSS / 物理占用，单位 MiB。比较各轮停写末值，同时核对下方网页峰值和 CPU。</p>
${table(['轮次','编号增量',...labels],r.blocks.map(b=>[b.n,b.ids,...roles.map(key=>{
  const s=b.rest[key]; return s?s.rssEnd.toFixed(1)+' / '+s.physicalEnd.toFixed(1):'—';
})]))}
<details open><summary>网页进程分轮明细</summary>
${table(['轮次','写入 / 停写秒数','写入 RSS 峰值','物理占用峰值','写入单核 %','停写单核 %'],r.blocks.map(b=>[
  b.n,b.copySeconds+' / '+b.restSeconds,b.copy.WebContent?.rssMax,b.copy.WebContent?.physicalMax,b.copy.WebContent?.cpu,b.rest.WebContent?.cpu]))}</details></article>
<article><h2>常驻端 · 后台与开关</h2>
${table(['阶段','时长（秒）',...head.slice(2)],Object.entries(r.phases).map(([k,s])=>[names[k],s.seconds,...overview('',s).slice(2)]))}
${r.cycleHost?table(head,[overview('反复开关',r.cycleHost)]):''}
<p>短开窗子进程每轮只在开窗后约 2 秒取一次样，按角色展示该采样时点的最大内存及平均累计 CPU 秒。无法据此计算整轮的子进程平均 CPU 百分比。收起后检查本次对应的面板、网页、GPU 和网络 PID 是否消失。</p>
${table(['短开窗角色','采样次数','最大 RSS','最大物理占用','平均累计 CPU 秒'],roles.slice(1).map((k,i)=>{
  const s=r.cycleStats[k]; return [labels[i+1],s.sampled,s.rssMax,s.physicalMax,s.avgCpuSeconds];
}))}</article>
<p><a href="process-samples.csv">逐进程 CSV</a> · <a href="summary.json">分段统计 JSON</a> · 只反映本次设备、素材和运行时段。曲线稳定不能排除更长时间或其他使用方式下的增长。</p></body></html>`;
}

/** 从指定原始记录生成新目录。保留异常记录并返回失败，避免覆盖先前报告或将短测当作长测。 */
function main(input,output) {
  if(!input || !output) throw Error('用法：node scripts/soak-report.mjs <采样目录> <新报告目录>');
  const rows=readFileSync(join(input,'samples.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const summary=analyze(rows,readFileSync(join(input,'probe.log'),'utf8'));
  mkdirSync(output);
  writeFileSync(join(output,'summary.json'),JSON.stringify(summary,null,2)+'\n');
  writeFileSync(join(output,'process-samples.csv'),toCsv(rows));
  writeFileSync(join(output,'report.html'),report(rows,summary));
  console.log(summary.seconds,'秒连续样本',summary.cycles,'轮开关',summary.issues);
  if(summary.issues.length) process.exitCode=1;
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) main(...process.argv.slice(2));

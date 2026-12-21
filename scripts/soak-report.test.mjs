// 只使用合成时钟和数值，防止把部分 macOS 采样或不同进程的 CPU 拼成一小时结论。
import test from 'node:test';
import assert from 'node:assert/strict';
import {analyze, toCsv} from './soak-report.mjs';

/** 制造六轮连续观察和十八次换 PID 的开关记录，RSS 与系统记账值故意不同。 */
function fixture() {
  const rows = [], log = [];
  let t=0, index=0, maxId=270, copyTicks=0;
  /** 按照真实脚本的进程生命周期和字段追加一帧。 */
  function frame(phase,block,open,dt=10) {
    t+=dt;
    if (phase==='open' || phase==='cycle_open') {
      index++;
      log.push('WINDOW visible=true key=false opacity=0');
    }
    if (phase==='copy') maxId=270+Math.floor(++copyTicks*1080/48);
    if (phase==='final_copy') maxId+=200;
    const row={t,utc:1700000000+t,phase,block,db:[100,maxId,10]};
    for (const [i,key] of ['host','panel','WebContent','GPU','Networking'].entries()) {
      if (i && !open) continue;
      row[key]={pid:i?index*10+i:1,rss:80+i,footprint:13+i,cpu_s:i && index>1?0.1:t/10};
    }
    if (open) log.push('PROBE '+JSON.stringify({pid:row.panel.pid,focused:false,values:[1,100,maxId,16,983,2,0,10,0]}));
    rows.push(row);
  }
  frame('cold',0,false);
  frame('background_idle',0,false);
  frame('background_copy',0,false);
  frame('open',0,true);
  for (let i=1;i<=6;i++) {
    for(let j=0;j<48;j++) frame('copy',i,true);
    for(let j=0;j<12;j++) frame('rest',i,true);
  }
  frame('closed',0,false,0.2);
  for (let i=1;i<=18;i++) {
    frame('cycle_open',i,true,2.5);
    frame('cycle_closed',i,false,1.5);
  }
  frame('final_copy',0,false);
  frame('final_idle',0,false);
  frame('end',0,false);
  return {rows,log:log.join('\n')};
}

test('按窗口存活的最小持续时间计时，分别计算 RSS、物理占用和同一 PID 的 CPU',()=>{
  const {rows,log}=fixture();
  const result=analyze(rows,log);
  assert.deepEqual(result.issues,[]);
  assert.equal(result.seconds,3600);
  assert.equal(result.cycles,18);
  assert.equal(result.open.WebContent.rssMax,82);
  assert.equal(result.open.WebContent.physicalMax,15);
  assert.equal(result.open.WebContent.cpu,10);
  assert.equal(result.blocks[0].copySeconds,480);
  assert.equal(result.blocks[0].restSeconds,120);
  assert.equal(result.probes.hidden,result.probes.count);
  const lines=toCsv(rows).trim().split('\n');
  const fresh=lines.find(line=>line.includes(',cycle_open,1,WebContent,'));
  assert.equal(fresh.split(',').at(-1),'');
});

test('拒绝用待机时间、关闭延迟或中途切换的网页 PID 补齐开窗时长',()=>{
  const {rows,log}=fixture();
  const end=rows.findIndex(r=>r.phase==='closed');
  rows.splice(end-1,1);
  rows[9].WebContent.pid=555;
  for(const row of rows.slice(30)) row.utc+=180;
  const result=analyze(rows,log);
  assert.equal(result.seconds,3590);
  assert.ok(result.issues.some(s=>s.includes('一小时')));
  assert.ok(result.issues.some(s=>s.includes('PID')));
  assert.ok(result.issues.some(s=>s.includes('时钟')));
});

test('结束帧、窗口、焦点、缓存或历史上限异常单独呈现',()=>{
  const {rows,log}=fixture();
  rows[20].db[0]=101;
  rows.pop();
  const result=analyze(rows,log.replace('key=false','key=true').replace(',10,0]',',13,0]'));
  for (const key of ['结束','窗口','缓存','100']) assert.ok(result.issues.some(s=>s.includes(key)),key);
});

test('即使最终追上历史编号，也不能遗漏中间整轮的页面刷新或悬挂图片引用',()=>{
  const {rows,log}=fixture();
  const stale=log.replaceAll(',1350,16,',',1349,16,').replace(',983,2,0,10,',',983,20,0,10,');
  const result=analyze(rows,stale);
  assert.ok(result.issues.some(s=>s.includes('第 1 轮') && s.includes('刷新')));
  assert.ok(result.issues.some(s=>s.includes('图片引用')));
});

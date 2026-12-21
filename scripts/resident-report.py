#!/usr/bin/env python3
"""分析 macOS 常驻端分层与多类负载，输出分阶段 CSV 和保留原指标的 JSON。"""
import argparse
import csv
import json
from pathlib import Path
import runpy
from statistics import median

SOURCE=runpy.run_path(str(Path(__file__).with_name('resident-macos.py')))
PLAN=SOURCE['PLAN']


def analyze(rows):
    """把组件启动对照与长测分开。每个区间独立核对单调时长、实际编号增量、CPU 及内存。"""
    issues=[]
    layers={}
    for key in SOURCE['MODES']:
        ready=[r for r in rows if r['trial']!=3 and r['mode']==key and r['stage']=='ready']
        if not ready:
            continue
        layers[key]=dict(runs=len(ready),**{k:median(r[k] for r in ready) for k in ['rss','footprint']},
                         **{k:median(r['vm'][k] for r in ready) for k in ['internal','external','compressed']})
    data=[r for r in rows if r['trial']==3 and r['stage']!='start']
    if not data or data[0]['stage']!='ready':
        raise ValueError('缺少长测初始帧')
    first,end=data[0],data[-1]
    if end['stage']!='end':
        issues.append('缺少运行结束记录')
    if any(r['pid']!=first['pid'] or r['mode']!=first['mode'] for r in data):
        issues.append('常驻端实例改变')
    if any(sum(r['db']['kinds'].values())>100 for r in data):
        issues.append('历史超过 100 条')
    if any(r['cpu_s']<a['cpu_s'] or r['t']<a['t'] for a,r in zip(data,data[1:])):
        issues.append('CPU 或单调时钟发生倒退')
    gap=max((r['t']-a['t'] for a,r in zip(data,data[1:])),default=0)
    slip=max(abs(r['utc']-first['utc']-r['t']+first['t']) for r in data)
    if gap>20 or slip>2:
        issues.append('相邻帧空缺超过 20 秒或墙钟偏差超过 2 秒')
    stages=[]
    before=first
    writes=expected=0
    for block in range(1,end['block']+1):
        for name,duration,count in PLAN:
            pts=[r for r in data if r['stage']==name and r['block']==block]
            label=f'第 {block} 轮 {name}'
            if not pts:
                issues.append(label+' 缺少采样')
                continue
            last=pts[-1]
            dt=last['t']-before['t']
            if dt<duration-0.1:
                issues.append(label+' 时间不足')
            # 混合阶段每六次有一条带排除标记的虚构文本，不应进入本地数据库。
            allowed=count-(count//6 if name=='mixed' else 0)
            added=last['db']['last']-before['db']['last']
            if added!=allowed:
                issues.append(f'{label} 编号增加 {added}，预期 {allowed}')
            writes+=count
            expected+=allowed
            cpu=100*(last['cpu_s']-before['cpu_s'])/dt if dt>0 and last['pid']==before['pid'] else None
            stages.append(dict(block=block,stage=name,seconds=round(dt,3),writes=count,added=added,
                               cpu=round(cpu,4) if cpu is not None else None,
                               rssMax=max(r['rss'] for r in pts),rssEnd=last['rss'],
                               footprintMax=max(r['footprint'] for r in pts),footprintEnd=last['footprint'],
                               internalEnd=last['vm']['internal'],externalEnd=last['vm']['external'],
                               compressedEnd=last['vm']['compressed'],dbEnd=last['db']['mib']))
            before=last
    seconds=round(end['t']-first['t'],3)
    if end['db']['last']!=expected or sum(end['db']['kinds'].values())!=min(expected,100):
        issues.append('最终编号或保留数不符')
    return dict(layers=layers,seconds=seconds,wallSeconds=round(end['utc']-first['utc'],3),
                gap=round(gap,3),slip=round(slip,3),mode=first['mode'],frames=len(data),
                writes=writes,expected=expected,accepted=end['db']['last'],history=end['db']['kinds'],
                lifetimePeak=max(r['vm']['lifetimePeak'] for r in data),
                rssMax=max(r['rss'] for r in data),footprintMax=max(r['footprint'] for r in data),
                cpu=round(100*(end['cpu_s']-first['cpu_s'])/seconds,4) if seconds>0 and not issues else None,
                complete75=seconds>=4500 and end['block']>=5 and not issues,issues=issues,stages=stages)


def main():
    """读取一次完整的原始记录，不覆盖此前实验。异常或不足 75 分钟时保留数据并返回非零。"""
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('samples',type=Path)
    parser.add_argument('output',type=Path)
    args=parser.parse_args()
    report=analyze([json.loads(line) for line in args.samples.read_text().splitlines()])
    args.output.mkdir(parents=True,exist_ok=False)
    (args.output/'summary.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    if report['stages']:
        with (args.output/'stages.csv').open('w',newline='') as f:
            writer=csv.DictWriter(f,fieldnames=report['stages'][0].keys())
            writer.writeheader()
            writer.writerows(report['stages'])
    print(report['seconds'],'秒',report['accepted'],'条入库',report['issues'])
    if not report['complete75']:
        raise SystemExit(1)


if __name__=='__main__':
    main()

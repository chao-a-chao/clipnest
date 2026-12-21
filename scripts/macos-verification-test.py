"""仅用合成样本验证 macOS 图形与后台报告口径，不启动应用或注册快捷键。"""
import json
from pathlib import Path
import runpy
import unittest

ROOT=Path(__file__).resolve().parent
gui=runpy.run_path(str(ROOT/'macos-gui.py'))


def event(ms,pid=10,tab=1,focus=1,key=True,visible=1,active=1):
    """生成无正文的面板标记。"""
    return 'GUI '+json.dumps({'pid':pid,'key':key,'visible':True,'data':[ms,tab,visible,focus,active,0,0]})


class Visibility(unittest.TestCase):
    """验证焦点、隐藏、换页与时间缺口分别阻断时长累计。"""

    def test_drop_inactive_and_gaps(self):
        """只有首尾均可见的同一页面才能贡献连续时长。"""
        lines=[event(0),event(5000),event(6000,visible=0),event(7000),event(9000,key=False),
               event(10000,active=0),event(11000,focus=0),event(14000),event(30000),
               event(31000,pid=12),event(32000,pid=12,tab=3),event(35000,pid=12,tab=3)]
        result=gui['visible_span'](lines)
        self.assertEqual(result['longestSamePageSeconds'],5)
        self.assertEqual(result['activeSeconds']['clipboard'],5)
        self.assertEqual(result['activeSeconds']['monitor'],3)

    def test_no_panel(self):
        """编译记录或空日志不得被算作验收。"""
        self.assertEqual(gui['visible_span'](['only built'])['longestSamePageSeconds'],0)

    def test_foreground_schedule(self):
        """未来台前测试只安排命名板写入，不向工具发送刷新、唤醒或聚焦命令。"""
        items=gui['schedule']('mixed75')
        self.assertEqual(sum(t for _,t,_ in items),4500)
        self.assertEqual(sum(c for _,_,c in items),3250)
        self.assertEqual(items[0],('idle',90,0))
        self.assertEqual(items[-1],('rest',180,0))
        self.assertEqual(gui['schedule']('images'),[('images',120,60)])
        self.assertEqual(gui['schedule']('Show'),[])


class Resident(unittest.TestCase):
    """使用合成的完整时间轴验证混合负载和系统内存指标。"""

    def setUp(self):
        """生成一轮数值样本，间隔十秒，不触碰真实进程。"""
        self.analyze=runpy.run_path(str(ROOT/'resident-report.py'))['analyze']
        self.rows=[]
        self.t=3
        self.last=0
        self.frame('ready')
        for stage,duration,count in gui['RESIDENT']['PLAN']:
            self.last+=count-(count//6 if stage=='mixed' else 0)
            for _ in range(duration//10):
                self.t+=10
                self.frame(stage,1)
        self.frame('end',1)

    def frame(self,stage,block=0):
        """独立设置记账值、RSS、压缩页和生命周期峰值，避免错误混用。"""
        self.rows.append(dict(trial=3,stage=stage,block=block,mode='symbol',pid=91,utc=1710000000+self.t,t=self.t,
                              rss=41,footprint=12,cpu_s=self.t/200,
                              vm=dict(internal=8,external=33,compressed=3,lifetimePeak=57,vmResident=41,reusable=0),
                              db=dict(last=self.last,mib=2,kinds=dict(text=min(self.last,100)))))

    def test_measures(self):
        """比较实际累积 CPU 和两种独立内存指标，隐私样本不计入历史。"""
        r=self.analyze(self.rows)
        self.assertEqual(r['writes'],650)
        self.assertEqual(r['accepted'],590)
        self.assertEqual(r['seconds'],900)
        self.assertEqual(r['lifetimePeak'],57)
        self.assertEqual(r['stages'][-1]['rssMax'],41)
        self.assertEqual(r['stages'][-1]['footprintMax'],12)
        self.assertEqual(r['stages'][-1]['cpu'],0.5)
        self.assertFalse(r['complete75'])

    def test_invalid(self):
        """时间偏差、进程替换、漏采、历史超限和缺结束帧不能静默通过。"""
        for index,key,value in [(1,'pid',7),(8,'utc',0),(2,'db',dict(last=0,mib=1,kinds=dict(text=101)))]:
            rows=[dict(r) for r in self.rows]
            rows[index][key]=value
            self.assertTrue(self.analyze(rows)['issues'])
        self.assertTrue(self.analyze(self.rows[:-1])['issues'])
        self.assertTrue(self.analyze(self.rows[:2]+self.rows[6:])['issues'])


if __name__=='__main__':
    unittest.main()

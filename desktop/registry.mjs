// 注册表是入口、搜索、快捷键及按需加载共用的唯一工具清单。
export const tools = [
  {id:'clipboard', title:'剪贴板历史', icon:'clipboard', color:'blue', file:'clipboard.js',
    description:'搜索、固定或再次复制最近的 100 条记录', keywords:'clipboard copy 粘贴 文本 链接 图片 文件'},
  {id:'tools', title:'压缩与解压', icon:'archive', color:'orange', file:'tools.js',
    description:'打包文件夹、预览压缩包，校验文件哈希', keywords:'zip rar 7z tar archive 文件 哈希 校验 常用工具 JSON Base64 时间戳 随机密码'},
  {id:'monitor', title:'系统监控', icon:'pulse', color:'green', file:'monitor.js',
    description:'查看 CPU、内存、网络速率和系统磁盘用量', keywords:'activity monitor 性能 存储 空间 网速 上传 下载 network'}
];

// macOS 在主页工具列表追加温控，保留原有三项的侧栏位置和快捷键。
export const thermal = {id:'thermal', title:'硬件温控', icon:'temperature', color:'orange', file:'thermal.js',
  description:'查看芯片温度，设置风扇模式和智能曲线', keywords:'temperature fan thermal 散热 转速 风扇 温度 电池 SoC'};

// AI 网关与密码本、截图一样是侧栏独立入口，不进入工具箱列表，避免挤占首屏工具位。
export const gateway = {id:'gateway', title:'AI 网关', icon:'gateway', file:'gateway.js',
  description:'把本机回环端口变成 OpenAI 兼容接口，统一管理渠道、模型别名与请求统计'};

/** 用名称、用途和中英文关键字筛选，空查询保持注册顺序。 */
export function matchTools(query, mac = false) {
  const words = query.trim().toLowerCase().split(/\s+/);
  const items = mac ? [...tools, thermal] : tools;
  return items.filter(item => {
    const text = [item.title, item.description, item.keywords].join(' ').toLowerCase();
    return words.every(word => text.includes(word));
  });
}

/** 将录入事件转换为平台无关组合，不接受单键、输入法组词或键盘自动重复。 */
export function keyBinding(event) {
  if (event.isComposing || event.repeat || !/^(Key[A-Z]|Digit[0-9]|Space|F([1-9]|1[0-2]))$/.test(event.code)) return null;
  const mods = [event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta'].filter(Boolean);
  return mods.length ? [...mods, event.code].join('+') : null;
}

/** 按当前平台将物理键组合显示为 macOS 符号或 Windows 习惯名称。 */
export function keyLabel(binding, mac) {
  const names = mac ? {Control:'⌃', Alt:'⌥', Shift:'⇧', Meta:'⌘'} : {Control:'Ctrl', Meta:'Win'};
  return binding.split('+').map(k => names[k] || k.replace(/^(Key|Digit)/,'')).join(mac ? '' : ' + ');
}

/** 按需串行采样。关闭或切换后使在途结果失效，快速重开也不能产生重叠请求。 */
export function createSampler(read, render, clock = globalThis) {
  let active = false, pending = false, timer, epoch = 0;
  /** 完成一次采样才安排下一次，不补发暂停期间错过的定时器。 */
  async function sample() {
    if (!active || pending) return;
    pending = true;
    const token = epoch;
    try {
      const value = await read();
      if (active && epoch === token) render(value);
    } catch (error) {
      if (active && epoch === token) render(null, error);
    } finally {
      pending = false;
      if (active && token !== epoch) sample();
      else if (active) timer = clock.setTimeout(sample, 2000);
    }
  }
  return {
    /** 进入可见的监控页面时立即请求首个样本。 */
    start() { if (!active) { active = true; sample(); } },
    /** 离开监控或最小化窗口时释放定时器。 */
    stop() { active = false; ++epoch; clock.clearTimeout(timer); }
  };
}

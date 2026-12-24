/* ClipNest release helpers — 无依赖：解析 GitHub 链接、比较版本、检查更新。
 * 安装包由 Tauri 读取发布版本，只有用户点击检查更新才会发起请求。 */
(function () {
  var cfg = window.CLIPNEST_CONFIG || {};
  var CURRENT_VERSION = String(cfg.version || '0.16.0').replace(/^v/i, '');

  function resolveRepo() {
    var repo = String(cfg.repo || '').trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/+$/, '');
    if (!repo && /\.github\.io$/i.test(location.hostname)) {
      var owner = location.hostname.split('.')[0];
      var seg = location.pathname.split('/').filter(Boolean)[0];
      if (owner && seg) repo = owner + '/' + seg;
    }
    return /^[^/\s]+\/[^/\s]+$/.test(repo) ? repo : '';
  }

  function releaseAsset(repo, version, name) {
    return 'https://github.com/' + repo + '/releases/download/v' + version + '/' + name;
  }

  function urls() {
    var repo = resolveRepo();
    if (!repo) {
      return { configured: false, repo: '', releases: '', latest: '', actions: '', pages: String(cfg.pagesUrl || '').trim(), download: '', dmg: '', macos: '', windows: '', web: '' };
    }
    var base = 'https://github.com/' + repo;
    var pages = String(cfg.pagesUrl || '').trim();
    if (!pages) {
      var parts = repo.split('/');
      pages = 'https://' + parts[0] + '.github.io/' + parts[1] + '/';
    }
    return {
      configured: true,
      repo: repo,
      releases: base + '/releases',
      latest: base + '/releases/latest',
      actions: base + '/actions',
      pages: pages,
      download: releaseAsset(repo, CURRENT_VERSION, 'ClipNest-' + CURRENT_VERSION + '.dmg'),
      dmg: releaseAsset(repo, CURRENT_VERSION, 'ClipNest-' + CURRENT_VERSION + '.dmg'),
      windows: releaseAsset(repo, CURRENT_VERSION, 'ClipNest-' + CURRENT_VERSION + '-windows-x64-setup.exe'),
      macos: releaseAsset(repo, CURRENT_VERSION, 'ClipNest-' + CURRENT_VERSION + '-macos.zip'),
      web: releaseAsset(repo, CURRENT_VERSION, 'ClipNest-web-' + CURRENT_VERSION + '.zip')
    };
  }

  function parse(version) {
    return String(version || '').replace(/^v/i, '').split('.').map(function (part) {
      var n = parseInt(part, 10);
      return isNaN(n) ? 0 : n;
    });
  }

  function compareVersions(a, b) {
    var pa = parse(a);
    var pb = parse(b);
    var len = Math.max(pa.length, pb.length);
    for (var i = 0; i < len; i += 1) {
      var diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff) return diff > 0 ? 1 : -1;
    }
    return 0;
  }

  /** 判断本页是否由 Tauri 桌面壳加载，普通网页不能访问本机接口。 */
  function hasNativeBridge() {
    return !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
  }

  /**
   * 保留现有页面动作名，通过 Tauri 调用同名的 Rust 命令，文件动作由本机工具统一分派。
   * @param {string} action 页面发起的具体操作。
   * @param {object} params 原生操作参数。
   * @returns {Promise} 本机执行结果，失败时抛出可直接提示的错误。
   */
  function callNative(action, params) {
    if (!hasNativeBridge()) return Promise.reject(new Error('此功能需要在 macOS 安装包中使用'));
    const isFileTool = ['pickArchive', 'pickFile', 'pickFolder', 'chooseFolder', 'listArchive',
      'extractArchive', 'hashFile', 'zipFolder', 'reveal'].includes(action);
    const command = isFileTool ? 'file_tool' : action.replace(/[A-Z]/g, (letter) => '_' + letter.toLowerCase());
    const args = isFileTool ? Object.assign({ action }, params) : params;
    return window.__TAURI__.core.invoke(command, args).catch((error) => {
      throw error instanceof Error ? error : new Error(String(error));
    });
  }

  window.ClipNestNative = { isNative: hasNativeBridge, call: callNative };
  if (hasNativeBridge()) document.documentElement.classList.add('native-app');

  function fetchVersion() {
    var u = urls();
    if (hasNativeBridge() && u.configured) {
      return callNative('fetchVersion', { url: u.pages + 'version.json' });
    }
    return fetch('version.json?ts=' + Date.now(), { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  function checkUpdate() {
    return fetchVersion().then(function (data) {
      var remote = String(data.version || '').replace(/^v/i, '');
      return {
        current: CURRENT_VERSION,
        remote: remote,
        hasUpdate: compareVersions(remote, CURRENT_VERSION) > 0,
        data: data
      };
    });
  }

  window.ClipNestRelease = {
    currentVersion: CURRENT_VERSION,
    native: hasNativeBridge(),
    resolveRepo: resolveRepo,
    urls: urls,
    compareVersions: compareVersions,
    fetchVersion: fetchVersion,
    checkUpdate: checkUpdate
  };
})();

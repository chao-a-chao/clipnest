/* ClipNest release helpers — 无依赖：解析 GitHub 链接、比较版本、检查更新。
 * 在 macOS 安装包（WKWebView）中通过原生通道读取线上 version.json，避免 file:// 下 fetch 受限。 */
(function () {
  var cfg = window.CLIPNEST_CONFIG || {};
  var CURRENT_VERSION = String(cfg.version || '0.5.1').replace(/^v/i, '');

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
      return { configured: false, repo: '', releases: '', latest: '', actions: '', pages: String(cfg.pagesUrl || '').trim(), download: '', dmg: '', macos: '', web: '' };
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

  function hasNativeBridge() {
    return !!(window.__CLIPNEST_NATIVE__ && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.clipnest);
  }

  /* 安装包内隐藏底部演示场景条（原生注入失败时的兜底） */
  function markNativeClass() {
    if (!hasNativeBridge()) return;
    var mark = function () {
      if (document.documentElement) document.documentElement.classList.add('native-app');
    };
    if (document.documentElement) mark();
    else document.addEventListener('DOMContentLoaded', mark);
  }
  markNativeClass();

  function fetchVersionViaNative(url) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        window.__clipnestResolveVersion = null;
        reject(new Error('native timeout'));
      }, 12000);
      window.__clipnestResolveVersion = function (payload) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.__clipnestResolveVersion = null;
        if (payload && payload.version) resolve(payload);
        else reject(new Error('native empty'));
      };
      try {
        window.webkit.messageHandlers.clipnest.postMessage({ action: 'fetchVersion', url: url });
      } catch (error) {
        done = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  function fetchVersion() {
    var u = urls();
    if (hasNativeBridge() && u.configured) {
      return fetchVersionViaNative(u.pages + 'version.json');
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

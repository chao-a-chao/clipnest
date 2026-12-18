/* ClipNest release helpers — 无依赖：解析 GitHub 链接、比较版本、检查更新 */
(function () {
  var cfg = window.CLIPNEST_CONFIG || {};
  var CURRENT_VERSION = String(cfg.version || '0.2.0').replace(/^v/i, '');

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

  function urls() {
    var repo = resolveRepo();
    if (!repo) {
      return { configured: false, repo: '', releases: '', latest: '', actions: '', pages: String(cfg.pagesUrl || '').trim(), download: '' };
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
      download: base + '/releases/latest'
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

  function fetchVersion() {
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
    resolveRepo: resolveRepo,
    urls: urls,
    compareVersions: compareVersions,
    fetchVersion: fetchVersion,
    checkUpdate: checkUpdate
  };
})();

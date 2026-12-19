/* 访问控制：按根目录 ban.json 决定哪些页面要查 IP、命中哪条规则要拦
 *
 * 流程：
 *   1. 读 /ban.json（no-store，改完刷新就生效）
 *   2. 当前路径不在 paths 里 → 什么都不做，直接放行
 *   3. 在列表里 → 并发查询多个 IP 接口，谁先成功用谁
 *   4. IP 命中规则 → 用规则里设定的标题/正文覆盖整个页面
 *
 * 失败即放行：ban.json 读不到、IP 查不出来、浏览器禁用了 JS，
 * 都不会挡住访客。
 */
(function () {
  'use strict';
  if (typeof window.fetch !== 'function' || typeof window.Promise !== 'function') return;

  var CONFIG_URL = '/ban.json';
  var IP_TIMEOUT = 4000;
  var IP_CACHE_KEY = '__ban_ip_cache';
  var IP_CACHE_TTL = 10 * 60 * 1000; // 同一会话 10 分钟内复用，别每次翻页都查一遍
  var SOURCES = [
    'https://ifconfig.co/json',
    'https://myip.ipip.net/json',
    'https://icanhazip.com',
    'https://api.ip.sb/ip',
    'https://ipinfo.io/ip'
  ];

  function normalizePath(value) {
    var path = String(value || '').trim().toLowerCase();
    if (!path) return '/';
    if (path.charAt(0) !== '/') path = '/' + path;
    if (path === '/index.html') return '/';
    if (path.length > 1 && path.charAt(path.length - 1) !== '/') path += '/';
    return path;
  }

  var here = normalizePath(location.pathname);

  /* ---------------- 取 IP ---------------- */

  function pickIp(text) {
    var v4 = String(text || '').match(/(?:\d{1,3}\.){3}\d{1,3}/);
    if (v4) return v4[0];
    var v6 = String(text || '').match(/(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{0,4}/i);
    return v6 ? v6[0] : '';
  }

  function parseBody(url, response) {
    if (/json/i.test(url)) {
      return response.json().then(function (data) {
        var source = data && data.data && typeof data.data === 'object' ? data.data : data;
        var ip = String((source && (source.origin || source.ip || source.ip_addr || source.query)) || '').trim();
        return ip || pickIp(JSON.stringify(data));
      });
    }
    return response.text().then(pickIp);
  }

  function queryOne(url) {
    return new Promise(function (resolve, reject) {
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (controller) controller.abort();
        reject(new Error('timeout'));
      }, IP_TIMEOUT);

      fetch(url, controller ? { signal: controller.signal, cache: 'no-store' } : { cache: 'no-store' })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return parseBody(url, res);
        })
        .then(function (ip) {
          clearTimeout(timer);
          ip ? resolve(ip) : reject(new Error('empty'));
        })
        .catch(function (err) {
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  // 并发竞速：第一个成功返回的就算数
  function fastestIp() {
    return new Promise(function (resolve, reject) {
      var pending = SOURCES.length;
      var done = false;
      SOURCES.forEach(function (url) {
        queryOne(url).then(function (ip) {
          if (done) return;
          done = true;
          resolve(ip);
        }, function () {
          pending -= 1;
          if (!done && pending === 0) reject(new Error('all failed'));
        });
      });
    });
  }

  function readCachedIp() {
    try {
      var raw = window.sessionStorage.getItem(IP_CACHE_KEY);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || !saved.ip) return null;
      if (Date.now() - Number(saved.at || 0) > IP_CACHE_TTL) return null;
      return saved.ip;
    } catch (err) {
      return null;
    }
  }

  function cacheIp(ip) {
    try {
      window.sessionStorage.setItem(IP_CACHE_KEY, JSON.stringify({ ip: ip, at: Date.now() }));
    } catch (err) {
      /* 隐私模式可能禁用 sessionStorage，忽略 */
    }
  }

  function resolveIp() {
    var cached = readCachedIp();
    if (cached) return Promise.resolve(cached);
    return fastestIp().then(function (ip) {
      cacheIp(ip);
      return ip;
    });
  }

  /* ---------------- 匹配与拦截 ---------------- */

  function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function ipMatches(ip, pattern) {
    var rule = String(pattern || '').trim();
    if (!rule) return false;
    if (rule === ip) return true;
    if (rule.indexOf('*') === -1) return false;
    var regex = new RegExp('^' + escapeRegExp(rule).replace(/\\\*/g, '\\d{1,3}') + '$');
    return regex.test(ip);
  }

  function findRule(ip, rules, path) {
    for (var i = 0; i < (rules || []).length; i += 1) {
      var rule = rules[i] || {};
      if (!ipMatches(ip, rule.ip)) continue;
      // 规则可以只对某些页面生效；没写 paths 就是所有被检查的页面
      if (Array.isArray(rule.paths) && rule.paths.length) {
        var scope = rule.paths.map(normalizePath);
        if (scope.indexOf(path) === -1) continue;
      }
      return rule;
    }
    return null;
  }

  function fill(text, ip) {
    return String(text == null ? '' : text).replace(/\{\{\s*ip\s*\}\}/gi, ip);
  }

  /** 跳转目标：完整网址或站内路径；不合法返回 null */
  function redirectTarget(rule, ip) {
    var raw = fill(rule.to || rule.url || '', ip).trim();
    if (!raw) return null;
    if (/^\/+https?:\/\//i.test(raw)) return raw.replace(/^\/+/, '');
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.charAt(0) === '/') return raw;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return raw; // mailto: 之类
    return null;
  }

  /** 自动跳转：先藏住页面，再跳走 */
  function redirect(rule, ip) {
    var target = redirectTarget(rule, ip);
    if (!target) return false;

    try { window.stop(); } catch (err) { /* 老浏览器没有 stop */ }

    // 标题换成中性提示，避免跳转前闪一下页面自己的标题
    try { document.title = '正在跳转…'; } catch (err2) { /* ignore */ }

    // 先白屏，避免原页面内容一闪而过
    try {
      document.documentElement.style.visibility = 'hidden';
    } catch (err3) { /* ignore */ }

    var delay = Number(rule.delay);
    if (!isFinite(delay) || delay < 0) delay = 0;

    setTimeout(function () {
      location.replace(target);
    }, delay);
    return true;
  }

  function block(rule, ip, defaults) {
    var base = defaults && typeof defaults === 'object' ? defaults : {};
    var title = fill(rule.title || base.title || '访问受限', ip);
    var message = fill(rule.message || base.message || '当前 IP 已被禁止访问本站。', ip);
    var html = fill(rule.html || base.html || '', ip);

    // 先掐掉页面上还在跑的东西
    try { window.stop(); } catch (err) { /* 老浏览器没有 stop */ }

    var wrap = document.createElement('div');
    wrap.setAttribute('role', 'alert');
    wrap.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:2147483647',
      'display:flex', 'align-items:center', 'justify-content:center',
      'padding:32px 20px', 'background:#05060e',
      'color:#e8ecf8', 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans SC",sans-serif',
      'overflow:auto', 'text-align:center'
    ].join(';');

    var card = document.createElement('div');
    card.style.cssText = 'max-width:640px;width:100%;padding:36px 30px;border-radius:20px;'
      + 'background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.12);'
      + 'box-shadow:0 24px 60px rgba(0,0,0,.5);line-height:1.8';

    if (html) {
      card.innerHTML = html;
    } else {
      var heading = document.createElement('h1');
      heading.textContent = title;
      heading.style.cssText = 'font-size:1.5rem;margin:0 0 14px;font-weight:700';
      card.appendChild(heading);

      String(message).split(/\n{2,}/).forEach(function (paragraph) {
        if (!paragraph.trim()) return;
        var p = document.createElement('p');
        p.textContent = paragraph;
        p.style.cssText = 'margin:0 0 10px;color:#9aa3bd;font-size:.95rem;white-space:pre-line';
        card.appendChild(p);
      });

      if (rule.showIp) {
        var meta = document.createElement('p');
        meta.textContent = 'IP：' + ip;
        meta.style.cssText = 'margin-top:18px;padding-top:14px;border-top:1px solid rgba(255,255,255,.1);'
          + 'font-family:Consolas,Menlo,monospace;font-size:.8rem;color:#6b7390';
        card.appendChild(meta);
      }
    }

    wrap.appendChild(card);

    // 清掉原页面内容，避免被拦的人还能看到
    try {
      document.documentElement.innerHTML = '';
      document.documentElement.appendChild(document.createElement('head'));
      document.documentElement.appendChild(document.createElement('body'));
      document.body.appendChild(wrap);
    } catch (err) {
      document.body.appendChild(wrap);
    }
  }

  /* ---------------- 主流程 ---------------- */

  fetch(CONFIG_URL, { cache: 'no-store' })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    })
    .then(function (config) {
      if (!config || !Array.isArray(config.paths)) return;
      var paths = config.paths.map(normalizePath);
      if (paths.indexOf(here) === -1) return;

      return resolveIp().then(function (ip) {
        var rule = findRule(ip, config.rules, here);
        if (!rule) return;

        // action 决定命中后的行为：redirect 跳走，其余一律按「拦截页」处理
        var action = String(rule.action || (rule.to || rule.url ? 'redirect' : 'block')).toLowerCase();
        if (action === 'redirect' || action === 'jump' || action === 'go') {
          if (redirect(rule, ip)) return;
        }
        block(rule, ip, config.defaults);
      });
    })
    .catch(function () {
      /* 读不到配置 / 查不到 IP → 放行 */
    });
})();

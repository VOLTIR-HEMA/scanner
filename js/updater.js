/*
 * Just Scan - update checker.
 * - Electron desktop: uses electron-updater through window.JSDesktop (auto download + install on restart).
 * - Web / Android / other hosts: checks the latest GitHub release and offers a manual download link.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.JSUpdater = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const DEFAULT_REPO = 'VOLTIR-HEMA/scanner';

    function parseVersion(v) {
        return String(v == null ? '' : v).trim().replace(/^v/i, '').split(/[-+]/)[0].split('.').map(n => parseInt(n, 10) || 0);
    }
    function compareVersions(a, b) {
        const pa = parseVersion(a), pb = parseVersion(b);
        const len = Math.max(pa.length, pb.length, 3);
        for (let i = 0; i < len; i++) {
            const x = pa[i] || 0, y = pb[i] || 0;
            if (x > y) return 1;
            if (x < y) return -1;
        }
        return 0;
    }

    async function check(opts) {
        opts = opts || {};
        const repo = opts.repo || DEFAULT_REPO;
        const current = String(opts.currentVersion || '0.0.0');
        const f = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
        if (!f) throw new Error('fetch unavailable');
        const res = await f('https://api.github.com/repos/' + repo + '/releases/latest', { headers: { Accept: 'application/vnd.github+json' } });
        if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'error'));
        const rel = await res.json();
        const latest = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
        return {
            updateAvailable: compareVersions(latest, current) > 0,
            current, latest,
            url: rel.html_url || ('https://github.com/' + repo + '/releases/latest'),
            downloadUrl: (Array.isArray(rel.assets) && rel.assets[0] && rel.assets[0].browser_download_url) || rel.html_url || ('https://github.com/' + repo + '/releases/latest'),
            notes: rel.body || '', publishedAt: rel.published_at || ''
        };
    }

    return { DEFAULT_REPO, parseVersion, compareVersions, check };
});

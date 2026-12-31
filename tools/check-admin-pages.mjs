/**
 * Opens the admin pages of a Magento module in a real browser and reports what a check with curl does not show:
 * - a new admin session cookie or the login page: something on the page logged the user out
 * - requests that are answered with an error, also static files
 * - errors and exceptions of JavaScript
 * - search fields (autocomplete) that stay empty although an object is saved
 *
 * The pages are the menu entries of the module (src/etc/adminhtml/menu.xml), for each list the form to add an object
 * and the first object to edit, and the sections of the settings (src/etc/adminhtml/system.xml). Every page is opened
 * after the one before in the same session, so a page that ends the session is found. Nothing is saved.
 *
 * Usage:
 *   ADMIN_PASSWORD=... node check-admin-pages.mjs <module directory> <admin URL> <admin user> [<path in the admin> ...]
 *
 * Needs Node.js 22 or newer and a Chrome that listens on CHROME_URL (http://127.0.0.1:9222 by default), for example:
 *   docker run -d --rm --name admin-check -p 127.0.0.1:9222:9222 --add-host <shop host>:host-gateway \
 *     chromedp/headless-shell:latest --ignore-certificate-errors
 * Use a test user of its own: a login ends the other sessions of the same user.
 */

import {existsSync, readFileSync} from 'node:fs';

const [moduleDirectory, adminUrl, user, ...extraPaths] = process.argv.slice(2);
const password = process.env.ADMIN_PASSWORD;
const chromeUrl = process.env.CHROME_URL ?? 'http://127.0.0.1:9222';

if (!moduleDirectory || !adminUrl || !user || !password) {
    console.error('Usage: ADMIN_PASSWORD=... node check-admin-pages.mjs <module directory> <admin URL> <admin user>' +
        ' [<path in the admin> ...]');
    process.exit(1);
}

const base = adminUrl.replace(/\/*$/, '/');
const wait = (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds); });

const target = await (await fetch(`${chromeUrl}/json/new?about:blank`, {method: 'PUT'})).json();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });

const pending = new Map();
const requests = new Map();
let lastId = 0;
let openRequests = new Set();
let loaded = () => {};
let session = null;
let findings = [];

const send = (method, params = {}) => new Promise((resolve) => {
    lastId += 1;
    pending.set(lastId, resolve);
    socket.send(JSON.stringify({id: lastId, method, params}));
});

const shorten = (url) => url.replace(base, '').replace(/^https?:\/\/[^/]+\/static\/(version\d+\/)?/, 'static: ')
    .slice(0, 160);

const events = {
    'Page.loadEventFired': () => loaded(),
    'Network.requestWillBeSent': ({requestId, request}) => {
        requests.set(requestId, request.url);
        openRequests.add(requestId);
    },
    'Network.loadingFinished': ({requestId}) => openRequests.delete(requestId),
    'Network.loadingFailed': ({requestId}) => openRequests.delete(requestId),
    'Network.responseReceived': ({response}) => {
        if (response.status >= 400) {
            findings.push(`${response.status} for ${shorten(response.url)}`);
        }
    },
    'Network.responseReceivedExtraInfo': ({requestId, headers}) => {
        const cookies = headers['Set-Cookie'] ?? headers['set-cookie'] ?? '';
        const value = [...cookies.matchAll(/^admin=([^;]+)/gm)].pop()?.[1];
        if (value && session && value !== session) {
            findings.push(`new session cookie from ${shorten(requests.get(requestId) ?? '?')}: the user is logged out`);
        }
        session = value ?? session;
    },
    'Runtime.exceptionThrown': ({exceptionDetails}) => findings.push(
        `JavaScript: ${(exceptionDetails.exception?.description ?? exceptionDetails.text).split('\n')[0].slice(0, 200)}`
    )
};

socket.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id) {
        pending.get(message.id)?.(message.result ?? {});
        pending.delete(message.id);
    } else {
        events[message.method]?.(message.params);
    }
};

const evaluate = async (expression) => (await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true
})).result?.value;

// waits for the page and then until no request is open for half a second
const settle = async () => {
    let quiet = 0;
    for (let i = 0; i < 80 && quiet < 5; i += 1) {
        await wait(100);
        quiet = openRequests.size === 0 ? quiet + 1 : 0;
    }
};

const open = async (path) => {
    openRequests = new Set();
    const load = new Promise((resolve) => { loaded = resolve; });
    await send('Page.navigate', {url: path.startsWith('http') ? path : base + path});
    await Promise.race([load, wait(30000)]);
    await settle();
};

const inspect = async () => {
    if (await evaluate('!!document.querySelector("#login-form")')) {
        findings.push('shows the login page');
    }
    const emptyFields = await evaluate(`[...document.querySelectorAll('input[id$="_autocomplete"]')].filter((field) =>
        !field.value && document.getElementById(field.id.replace(/_autocomplete$/, ''))?.value)
        .map((field) => field.name)`);
    (emptyFields ?? []).forEach((name) => findings.push(`the field ${name} is empty although a value is saved`));
};

let failed = 0;
let checked = 0;

const check = async (path) => {
    findings = [];
    await open(path);
    await inspect();
    checked += 1;
    const unique = [...new Set(findings)];
    console.log(`${unique.length ? 'FAILED' : 'ok    '} ${shorten(path)}`);
    unique.forEach((finding) => console.log(`         ${finding}`));
    failed += unique.length ? 1 : 0;

    return unique.length === 0;
};

const login = async () => {
    session = null;
    await send('Network.clearBrowserCookies');
    await open('');
    await evaluate(`document.querySelector('#username').value = ${JSON.stringify(user)};
        document.querySelector('#login').value = ${JSON.stringify(password)};`);
    session = null;
    const load = new Promise((resolve) => { loaded = resolve; });
    await evaluate('document.querySelector("#login-form").submit()');
    await Promise.race([load, wait(30000)]);
    await settle();
    if (await evaluate('!!document.querySelector("#login-form") || !document.querySelector(".page-wrapper")')) {
        console.error('The login failed');
        process.exit(1);
    }
};

await send('Page.enable');
await send('Network.enable');
await send('Runtime.enable');
await login();

// menus name the ID of a route, the address has its front name
const routes = `${moduleDirectory}/src/etc/adminhtml/routes.xml`;
const frontNames = new Map(existsSync(routes)
    ? [...readFileSync(routes, 'utf8').matchAll(/<route\s[^>]*>/g)]
        .map(([route]) => [route.match(/\sid="([^"]+)"/)?.[1], route.match(/\sfrontName="([^"]+)"/)?.[1]])
    : []);

const menu = `${moduleDirectory}/src/etc/adminhtml/menu.xml`;
const paths = existsSync(menu)
    ? [...readFileSync(menu, 'utf8').matchAll(/\saction="([^"]+)"/g)]
        .map((match) => match[1].replace(/^[^/]+/, (id) => frontNames.get(id) ?? id))
    : [];

const system = `${moduleDirectory}/src/etc/adminhtml/system.xml`;
if (existsSync(system)) {
    paths.push(...[...readFileSync(system, 'utf8').matchAll(/<section\s[^>]*?\bid="([^"]+)"/g)]
        .map((match) => `admin/system_config/edit/section/${match[1]}`));
}

const visit = async (path) => {
    if (!await check(path)) {
        await login();
    }
};

for (const path of [...paths, ...extraPaths]) {
    await visit(path);
    // the list again, because a failed check starts a new session
    await open(path);
    // the source of the page, because scripts with the address of a button are removed after they ran
    const links = await evaluate(`(async () => {
        const html = (await (await fetch(location.href)).text()).replace(/\\\\\\//g, '/').replace(/&quot;/g, '"');
        const find = (action) => html.match(new RegExp('https?://[^"\\'\\\\s]+/' + action + '/[^"\\'\\\\s]*'))?.[0];
        return [find('add'), find('new'), find('edit')].filter(Boolean);
    })()`);
    for (const link of links ?? []) {
        await visit(link);
        // the next click of a user
        await visit(path);
    }
}

await fetch(`${chromeUrl}/json/close/${target.id}`);

if (checked === 0) {
    console.log('No admin pages found');
}
console.log(`${checked} pages opened, ${failed} with findings`);
process.exit(failed ? 1 : 0);

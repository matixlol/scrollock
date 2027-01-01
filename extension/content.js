/* global chrome, browser, ScrollockRules, ScrollockTimer */
(() => {
  const api = globalThis.browser || chrome;
  const site = ScrollockRules.siteForHost(location.hostname);
  let expiresAt = 0,
    gate,
    gateLabel;
  // Closed-shadow events are retargeted to the host, so sites cannot recognize
  // our input as an editor. Isolate shortcuts before site capture handlers,
  // without cancelling native typing, range keys, selection, Tab or IME.
  for (const type of ["keydown", "keypress", "keyup"]) {
    window.addEventListener(
      type,
      (event) => {
        if (gate && event.composedPath().includes(gate))
          event.stopImmediatePropagation();
      },
      true,
    );
  }
  // A short counts as opened when it is the page that loaded or a link the
  // user followed from outside the player. Shorts the player advances to by
  // swiping, scrolling, arrow keys or autoplay are the feed and stay blocked.
  const openedShorts = new Set();
  const player = "ytd-shorts, shorts-page";
  const openShort = (url) => {
    const id = ScrollockRules.shortId(url.pathname);
    if (id) openedShorts.add(id);
  };
  if (site === "youtube") {
    openShort(location);
    window.addEventListener(
      "click",
      (event) => {
        const link = event
          .composedPath()
          .find((node) => node instanceof HTMLAnchorElement && node.href);
        if (event.isTrusted && link && !link.closest(player))
          openShort(new URL(link.href));
      },
      true,
    );
    // While an opened short is showing, stop the gestures that move the player
    // to the next one. Comments and other panels keep scrolling normally.
    const panel =
      "ytd-engagement-panel-section-list-renderer, ytm-bottom-sheet-renderer, bottom-sheet-container, input, textarea, [contenteditable]";
    const pinned = (event) =>
      document.documentElement.hasAttribute("data-scrollock-short") &&
      !event
        .composedPath()
        .some((node) => node instanceof Element && node.matches(panel));
    const stop = (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const inPlayer = (event) =>
      event
        .composedPath()
        .some((node) => node instanceof Element && node.matches(player));
    window.addEventListener(
      "wheel",
      (event) => {
        if (pinned(event) && inPlayer(event)) stop(event);
      },
      { capture: true, passive: false },
    );
    window.addEventListener(
      "keydown",
      (event) => {
        if (
          pinned(event) &&
          ["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(event.key)
        )
          stop(event);
      },
      true,
    );
    let touchStart = null;
    window.addEventListener(
      "touchstart",
      (event) => {
        touchStart = event.touches.length === 1 ? event.touches[0] : null;
      },
      { capture: true, passive: true },
    );
    for (const type of ["touchmove", "touchend"])
      window.addEventListener(
        type,
        (event) => {
          const touch = event.changedTouches[0];
          if (!touchStart || !touch || !pinned(event) || !inPlayer(event))
            return;
          const dx = Math.abs(touch.clientX - touchStart.clientX);
          const dy = Math.abs(touch.clientY - touchStart.clientY);
          // Vertical swipes change shorts; horizontal drags scrub the video.
          if (dy > 10 && dy > dx) stop(event);
        },
        { capture: true, passive: false },
      );
  }
  // Keep the site shell, navigation and search controls intact. Never fall back
  // to hiding body/main when a site changes its feed markup.
  const feeds = {
    x: '[data-testid="primaryColumn"] section[role="region"], [data-testid="primaryColumn"] [data-testid="cellInnerDiv"], main section[aria-labelledby], main [id^="urt:"], main li[data-index], main [data-href*="/status/"]',
    instagram:
      'main > :nth-child(1) > div[style], main article, main div:has(> div > div > a[href^="/p/"]), section > main div.xw7yly9 > div.xmnaoh6',
    youtube:
      "ytd-browse, ytd-shorts, ytm-shorts, shorts-page, ytm-reel-video-renderer, .rich-grid-renderer-contents, ytm-browse ytm-section-list-renderer",
  };
  const youtubeChannel =
    'ytd-browse[page-subtype="channels"] ytd-two-column-browse-results-renderer, ytm-browse .tab-content[tab-title], ytm-browse .rich-grid-renderer-contents, ytm-browse ytm-section-list-renderer';
  // Signed out, Instagram's home route is a landing page in a <main> article
  // with the log in button. Feed posts always link to their author; the
  // landing page has no links, so it stays usable.
  const signedOutLanding = (element) =>
    site === "instagram" &&
    element.matches("article") &&
    !element.querySelector("a[href]");
  // A profile's name and tabs stay, even if X puts them next to the posts.
  const profileHeader = (element) =>
    site === "x" &&
    ScrollockRules.xProfile(location.pathname) &&
    element.querySelector('[role="tablist"]');
  // X changes the address before it replaces the page. Until it does, posts of
  // the page being left must not be judged by the rules of the new one: what was
  // hidden stays hidden, and none of it counts as part of an opened post.
  let page;
  let previous = { posts: new Map(), targets: new Set() };
  let leaving = previous;
  const postKey = (article) =>
    [
      article.closest('[tabindex="-1"]') ? "opened" : "",
      article.closest("[data-href]")?.getAttribute("data-href"),
      article.querySelector('a[href*="/status/"]')?.getAttribute("href"),
    ].join(" ");
  const fromLeavingPage = (element) =>
    [element, ...element.querySelectorAll("article")].some((article) =>
      leaving.posts.has(article),
    );
  function trackLeavingPage() {
    const post = ScrollockRules.xPost(location.pathname);
    // The photo viewer and the page behind it are on screen together.
    if (!post?.viewer && location.pathname !== page) {
      if (page) leaving = previous;
      page = location.pathname;
    }
    for (const [article, key] of leaving.posts)
      if (!article.isConnected || postKey(article) !== key)
        leaving.posts.delete(article);
    // X can reuse a post's element on the next page, so once the opened post is
    // there, the page has been replaced.
    if (
      post &&
      leaving.posts.size &&
      [...document.querySelectorAll('main [tabindex="-1"]')].some(
        (element) =>
          element.matches("article, :has(> article)") &&
          element.querySelector(`a[href*="/status/${post.id}"]`) &&
          !fromLeavingPage(element),
      )
    )
      leaving.posts.clear();
  }
  // Comments on an X post. X serves two web apps: the older one has a
  // cellInnerDiv per post, the 2026 one a list row per post or reply group.
  const embed = '[data-slot="embedded-tweet-frame"]';
  let thread = {};
  function postsIn(row) {
    return [...row.querySelectorAll("article")]
      .filter((article) => !article.parentElement.closest(`article, ${embed}`))
      .flatMap((article) => {
        const wrapper = article.closest("[data-href]");
        const links = [
          ...article.querySelectorAll(
            `a[href*="/status/"]:not(${embed} a):has(time)`,
          ),
          ...article.querySelectorAll(`a[href*="/status/"]:not(${embed} a)`),
        ].map((link) => link.getAttribute("href"));
        if (wrapper) links.unshift(wrapper.getAttribute("data-href"));
        const posts = links
          .map((link) => /\/(\w+)\/status\/(\d+)/.exec(link))
          .filter(Boolean)
          .map(([, handle, id]) => ({ handle: handle.toLowerCase(), id }));
        // The opened post's text can link to another post before its own
        // timestamp does.
        const opened =
          !wrapper && article.matches('[tabindex="-1"], [tabindex="-1"] > *');
        const post = opened
          ? posts.find(({ id }) => id === thread.id) || { id: thread.id }
          : posts[0];
        return post ? [{ ...post, element: wrapper || article }] : [];
      });
  }
  // Everything below the opened post that its author did not write. The posts it
  // replies to stay, and so do the author's thread and comments.
  function xComments({ id, handle, viewer }) {
    if (thread.id !== id)
      thread = { id, author: handle.toLowerCase(), context: new Set([id]) };
    // The viewer covers another page, which must keep its scroll position.
    const targets = new Set(
      viewer ? document.querySelectorAll("main [data-scrollock-feed]") : [],
    );
    const scope = viewer ? '[role="dialog"]' : "main";
    const old = viewer ? scope : '[data-testid="primaryColumn"]';
    const rows = [
      ...document.querySelectorAll(
        `${old} [data-testid="cellInnerDiv"], ${scope} [id^="urt:conversation:"] > ul > li[data-index]`,
      ),
    ]
      .filter((element) => !fromLeavingPage(element))
      .map((element) => ({ element, posts: postsIn(element) }));
    // X unmounts rows that scroll away, including the opened post. Remember what
    // was above it, so that what is above those posts is recognized too.
    const last = rows.findLastIndex(({ posts }) =>
      posts.some((post) => thread.context.has(post.id)),
    );
    let opened;
    for (const { element, posts } of rows.slice(0, last + 1))
      for (const post of posts) {
        thread.context.add(post.id);
        if (post.id !== id) continue;
        opened = element;
        if (post.handle && post.handle !== "i") thread.author = post.handle;
      }
    let hidden = false;
    let suggestions = false;
    for (const { element, posts } of rows.slice(last + 1)) {
      // "Discover more" and similar headings start recommended posts.
      suggestions ||= Boolean(element.querySelector("h2:not(article h2)"));
      const others = posts.filter((post) => post.handle !== thread.author);
      // Rows without posts, such as "Show replies", belong to the row above.
      if (
        suggestions ||
        (posts.length ? others.length === posts.length : hidden)
      ) {
        targets.add(element);
        hidden = true;
      } else {
        for (const post of others) targets.add(post.element);
        if (posts.length) hidden = others.includes(posts.at(-1));
      }
      thread.blocked ||= hidden || others.length > 0;
    }
    return { targets, opened: thread.blocked && opened };
  }
  // The profile an Instagram or YouTube link goes to, if it is one.
  const profile = (link) =>
    (site === "instagram"
      ? /^\/([\w.]+)\/?$/
      : /^\/(@[^/]+|channel\/[^/]+)\/?$/
    )
      .exec(new URL(link.href, location.href).pathname)?.[1]
      .toLowerCase();
  // Instagram comments have no stable markup except their own link, around the
  // time they were posted: /p/<post>/c/<comment>/.
  function instagramComments() {
    const targets = new Set();
    const permalink = 'a[href*="/c/"]:has(time)';
    const lists = new Map();
    for (const link of document.querySelectorAll(
      `main ${permalink}, [role="dialog"] ${permalink}`,
    )) {
      const root = link.closest('[role="dialog"], main');
      // A comment ends where its parent holds another comment or the post.
      let row = link;
      while (
        row.parentElement !== root &&
        row.parentElement.querySelectorAll(permalink).length === 1 &&
        !row.parentElement.querySelector(
          `time:not(${permalink} time), h1, h2, header, nav, textarea, form, video`,
        )
      )
        row = row.parentElement;
      // The post shows its author before its own date.
      const date = root.querySelector(`time:not(${permalink} time)`);
      const author =
        date &&
        [
          ...(root.querySelector("header") || root).querySelectorAll("a[href]"),
        ].find(
          (element) =>
            profile(element) &&
            element.compareDocumentPosition(date) &
              Node.DOCUMENT_POSITION_FOLLOWING,
        );
      const commenter = [...row.querySelectorAll("a[href]")].find(profile);
      if (!author || !commenter || profile(author) !== profile(commenter))
        targets.add(row);
      const list = row.parentElement;
      lists.set(list, [...(lists.get(list) || []), row]);
    }
    // Hide what loads more comments below a list. Left visible under hidden
    // comments, it would stay on screen and load every page in a row.
    for (const rows of lists.values())
      if (rows.length > 1)
        for (
          let next = rows.at(-1).nextElementSibling;
          next;
          next = next.nextElementSibling
        )
          if (
            next !== gate &&
            !next.querySelector("a[href], time, textarea, form, section, video")
          )
            targets.add(next);
    return { targets };
  }
  // YouTube loads replies and further pages only when they are on screen, and
  // content.css keeps them off it. What is left is the first page of comments,
  // which starts with the one the channel pinned.
  function youtubeComments() {
    const owner = document.querySelector("ytd-video-owner-renderer a[href]");
    const targets = new Set(
      [...document.querySelectorAll("ytd-comment-thread-renderer")].filter(
        (comment) => {
          const author = comment.querySelector(
            "#author-text[href], #author-comment-badge a[href]",
          );
          return (
            !owner ||
            !author ||
            !profile(owner) ||
            profile(owner) !== profile(author)
          );
        },
      ),
    );
    const [first] = targets;
    // The mobile site shows a button with a comment on it, which opens the rest.
    for (const element of document.querySelectorAll(
      'ytm-comments-entry-point-header-renderer, ytm-comment-section-renderer, ytm-comment-thread-renderer, ytm-item-section-renderer[section-identifier="comment-item-section"], ytm-engagement-panel-section-list-renderer[target-id*="comments"]',
    ))
      targets.add(element);
    // YouTube manages the list itself, so keep the notice out of it.
    return { targets, before: first?.closest("ytd-item-section-renderer") };
  }
  function commentTargets() {
    if (site === "youtube") return youtubeComments();
    if (site === "instagram")
      return ScrollockRules.instagramPost(location.pathname)
        ? instagramComments()
        : null;
    const post = ScrollockRules.xPost(location.pathname);
    return post && xComments(post);
  }
  function render() {
    if (!document.documentElement) return;
    const unlocked = expiresAt > Date.now();
    const blocked =
      !unlocked &&
      ScrollockRules.blockedRoute(site, location.pathname, openedShorts);
    document.documentElement.toggleAttribute(
      "data-scrollock-short",
      !unlocked &&
        !blocked &&
        site === "youtube" &&
        Boolean(ScrollockRules.shortId(location.pathname)),
    );
    document.documentElement.toggleAttribute(
      "data-scrollock-unlocked",
      unlocked,
    );
    document.documentElement.toggleAttribute("data-scrollock-blocked", blocked);
    const selector =
      site === "instagram" && /^\/reels?(?:\/|$)/.test(location.pathname)
        ? "main > div"
        : site === "youtube" && ScrollockRules.youtubeChannel(location.pathname)
          ? youtubeChannel
          : feeds[site];
    if (site === "x") trackLeavingPage();
    const comments = !unlocked && !blocked && commentTargets();
    const targets =
      comments?.targets ||
      new Set(
        blocked && selector
          ? [...document.querySelectorAll(selector)].filter(
              (element) =>
                element !== gate &&
                !signedOutLanding(element) &&
                !profileHeader(element),
            )
          : [],
      );
    if (!unlocked && leaving.posts.size)
      for (const element of leaving.targets)
        if (fromLeavingPage(element)) targets.add(element);
    document.querySelectorAll("[data-scrollock-feed]").forEach((element) => {
      if (!targets.has(element)) element.removeAttribute("data-scrollock-feed");
    });
    targets.forEach((element) => {
      if (!element.hasAttribute("data-scrollock-feed"))
        element.setAttribute("data-scrollock-feed", "");
    });
    if (site === "x")
      previous = {
        posts: new Map(
          [...document.querySelectorAll("main article")].map((article) => [
            article,
            postKey(article),
          ]),
        ),
        targets: new Set(unlocked ? [] : targets),
      };
    // Put the notice before the outermost feed target, so it is never inside
    // hidden content, or right below the opened post. X's list of comments can
    // be many screens long, even while they are hidden.
    const opened = comments && comments.opened;
    const first =
      (blocked || (comments && site !== "x")) &&
      ((comments && comments.before) ||
        [...targets].find(
          (element) => !element.parentElement.closest("[data-scrollock-feed]"),
        ));
    const anchor = opened || first;
    if (anchor && !gate) {
      gate = document.createElement("div");
      gate.id = "scrollock-gate";
      const shadow = gate.attachShadow({ mode: "closed" });
      shadow.innerHTML = `<style>:host{--background:#fff;--label:#000;--secondary:#6c6c70;--action:#007aff;color-scheme:light dark!important;display:block!important;position:relative!important;box-sizing:border-box!important;flex:1 1 100%!important;min-width:0!important;width:100%!important;background:var(--background)!important;color:var(--label)!important;font:17px/1.3 -apple-system,BlinkMacSystemFont,system-ui!important}main,.actions{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:16px}button{-webkit-appearance:none;appearance:none;min-height:44px;padding:8px 4px;border:0;border-radius:8px;background:transparent;color:var(--action);font:inherit;cursor:pointer}button:focus-visible{outline:2px solid var(--action);outline-offset:2px}button:active{opacity:.5}button:disabled{opacity:.4}p{margin:0;padding:0 16px 16px;font-size:13px;color:var(--secondary)}p:empty{display:none}form{padding:0 16px}label{display:block;margin-bottom:12px;font-size:15px}input{box-sizing:border-box;display:block;width:100%;min-height:44px;margin-top:6px;padding:10px;border:1px solid var(--secondary);border-radius:8px;background:var(--background);color:var(--label);font:16px -apple-system,BlinkMacSystemFont,system-ui}.actions{padding:0 0 8px}@media(prefers-color-scheme:dark){:host{--background:#1c1c1e;--label:#fff;--secondary:#aeaeb2;--action:#0a84ff}}</style><main><span></span><button id="open">Unblock</button></main><form hidden><label>Minutes<input type="number" inputmode="numeric" min="1" max="60" step="1" value="5" required></label><label>Why are you unblocking?<input id="reason" type="text" maxlength="280" placeholder="A brief reason" required></label><div class="actions"><button type="button" id="cancel">Cancel</button><button type="submit">Unblock</button></div></form><p role="status" aria-live="polite"></p>`;
      gateLabel = shadow.querySelector("span");
      const button = shadow.querySelector("button");
      const form = shadow.querySelector("form");
      ScrollockTimer(shadow.querySelector("input"));
      button.addEventListener("click", (event) => {
        if (!event.isTrusted) return;
        form.hidden = false;
        button.hidden = true;
        shadow.querySelector("input").focus({ preventScroll: true });
      });
      shadow.querySelector("#cancel").addEventListener("click", () => {
        form.hidden = true;
        button.hidden = false;
        button.focus();
      });
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const submit = form.querySelector('[type="submit"]');
        if (!event.isTrusted || submit.disabled) return;
        const status = shadow.querySelector('[role="status"]');
        const reason = shadow.querySelector("#reason").value.trim();
        if (!reason) {
          status.textContent = "Enter a brief reason.";
          return;
        }
        submit.disabled = true;
        status.textContent = "";
        try {
          const result = await api.runtime.sendMessage({
            type: "unlock",
            minutes: Number(shadow.querySelector("input").value),
            reason,
          });
          if (!result.ok) throw new Error(result.error);
          if (result.warning) alert(`Feed unblocked. ${result.warning}`);
          const state = await api.runtime.sendMessage({ type: "state" });
          expiresAt = state.leases?.[site]?.expiresAt || 0;
          render();
        } catch (error) {
          status.textContent = error.message;
        } finally {
          submit.disabled = false;
        }
      });
    }
    if (first && first.previousSibling !== gate) first.before(gate);
    if (opened && opened.lastChild !== gate) opened.append(gate);
    const label = comments ? "Comments blocked" : "Feed blocked";
    if (anchor && gateLabel.textContent !== label)
      gateLabel.textContent = label;
    if (!anchor && gate) {
      gate.remove();
      gate = null;
    }
  }
  api.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.leases) {
      expiresAt = changes.leases.newValue?.[site]?.expiresAt || 0;
      render();
    }
  });
  api.runtime
    .sendMessage({ type: "state" })
    .then((result) => {
      expiresAt = result.leases?.[site]?.expiresAt || 0;
      render();
    })
    .catch(() => {});
  new MutationObserver(render).observe(document, {
    childList: true,
    subtree: true,
  });
  setInterval(render, 500);
  addEventListener("pageshow", render);
  addEventListener("popstate", render);
  document.addEventListener("visibilitychange", render);
  render();
})();

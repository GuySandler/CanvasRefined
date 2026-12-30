/*
Canvas Mail Refined — the "Experiments" inbox replacement.

Mounted only on /conversations and only when the `canvas_mail` switch is on. It
draws a full-viewport three-pane mail client over Canvas and talks to the
documented Conversations API, so Canvas' own React inbox never has to be
re-styled or patched: whatever it renders underneath simply isn't visible.

Everything lives in this IIFE: content scripts share one isolated world, and
top-level names would collide with content.js' globals.
*/
(() => {
    "use strict";

    const ROOT_ID = "canvasrefined-mail-root";
    const HTML_CLASS = "cr-mail-open";
    const STORAGE_KEY = "canvas_mail";
    const LIST_PER_PAGE = 30;
    const LIST_INITIAL_RENDER = 20;
    const LIST_RENDER_STEP = 10;
    // The whole mailbox is mirrored into the cache once, then kept fresh with a
    // cheap first-page poll plus an occasional resync. 50 per page keeps the
    // full pull to a handful of requests without hammering Canvas.
    const FULL_SYNC_PER_PAGE = 50;
    const FULL_SYNC_MAX_PAGES = 40;
    const FULL_RESYNC_MS = 20 * 60 * 1000;
    const AUTO_REFRESH_MS = 4 * 60 * 1000;
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const SELF_TTL_MS = 60 * 60 * 1000;
    const CACHE_PREFIX = "canvas_mail_cache_v1_";
    const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
    const READ_STORE_PREFIX = "canvas_mail_read_v1_";
    const SELF_STORE_PREFIX = "canvas_mail_self_v1_";
    const READ_STORE_TTL_MS = 45 * 24 * 60 * 60 * 1000;

    const FOLDERS = [
        { id: "inbox", label: "Inbox", icon: "inbox" },
        { id: "starred", label: "Starred", icon: "star" },
        { id: "sent", label: "Sent", icon: "send" },
        { id: "archived", label: "Archived", icon: "archive" },
    ];

    // API scopes. The inbox has no scope on purpose: the index default is every
    // non-archived conversation, which is what an inbox should show.
    const FOLDER_SCOPES = { inbox: null, starred: "starred", sent: "sent", archived: "archived" };

    // Inbox groupings, in the order they are drawn.
    const SECTIONS = [
        { id: "unread", key: "mail_section_unread", label: "Unread" },
        { id: "week", key: "mail_section_week", label: "This week" },
        { id: "earlier", key: "mail_section_earlier", label: "Earlier" },
    ];

    const state = {
        ready: false,
        // Styles page glass knobs, until readFlag() has read them.
        mailOpacity: 100,
        mailBlur: 2,
        userId: null,
        userIdAt: 0,
        folder: "inbox",
        list: [],
        listLoading: false,
        listError: "",
        listLoaded: false,
        listHasMore: false,
        listNextUrl: null,
        listRenderLimit: LIST_INITIAL_RENDER,
        listLoadingMore: false,
        listComplete: false,
        listSyncing: false,
        listSyncGen: 0,
        listSyncFolder: "",
        railSignature: "",
        listHtml: "",
        listTitleHtml: "",
        skeletonGraceUntil: 0,
        skeletonTimer: 0,
        listFetchedAt: 0,
        listGen: 0,
        listVersion: 0,
        sortedList: null,
        sortedVersion: -1,
        unreadIds: null,
        readOverrides: new Map(),
        readStoreKey: "",
        readStoreLoaded: false,
        readStoreTimer: 0,
        readPushing: false,
        search: "",
        context: "",
        unreadCount: null,
        openId: null,
        detail: null,
        detailLoading: false,
        detailError: "",
        detailGen: 0,
        confirmDelete: null,
        replySending: false,
        lastReply: "",
        replyDrafts: {},
        replyRecipients: [],
        replyQuery: "",
        replyResults: [],
        replySearching: false,
        readerConvId: null,
        mobileReader: false,
        railOpen: false,
        activeContextsOnly: true,
        activeContextCodes: null,
        activeContextNames: null,
        activeCourseList: [],
        activeGroupList: [],
        activeContextsLoading: false,
        courseNameById: {},
        courseDirectoryLoaded: false,
        courseDirectoryLoading: false,
        showCourseColors: true,
        courseColors: {},
        courseColorsLoaded: false,
        lastRefreshAt: 0,
        animEntrance: false,
        animStagger: false,
        animIn: false,
        workflowOverrides: new Map(),
        conversationFolderId: undefined,
        savedTitle: null,
        compose: null,
    };

    let root = null;
    let enabled = false;
    let mounted = false;
    let unreadTimer = 0;
    let refreshAgeTimer = 0;
    let mailAnimDoneTimer = 0;
    let toastTimer = 0;
    let entranceWaitTimer = 0;
    let entranceWaitDeadline = 0;
    let mailResizeObserver = null;
    let watchedContent = null;
    let surfaceTimer = 0;
    let listSearchTimer = 0;
    let recipientTimer = 0;
    let replyRecipientTimer = 0;
    let replyRecipientGen = 0;
    const readPushQueue = new Map();
    const haystackCache = new WeakMap();
    // Lowercased plain text of every message body we know about, keyed by conversation id.
    // The list payload only carries a one-line preview, so without this a keyword that
    // appears further down a thread is invisible to the search box.
    const bodyTextCache = new Map();
    let bodiesIndexed = false;

    // ---------------------------------------------------------------------
    // Small helpers
    // ---------------------------------------------------------------------
    function t(key, fallback) {
        try {
            if (typeof getMsg === "function") {
                const msg = getMsg(key, fallback);
                if (msg) return msg;
            }
        } catch (_) { /* content.js not around yet */ }
        try {
            const msg = chrome.i18n.getMessage(key);
            if (msg) return msg;
        } catch (_) { /* extension context gone */ }
        return fallback !== undefined ? fallback : "";
    }

    function esc(value) {
        return String(value === null || value === undefined ? "" : value).replace(/[&<>"']/g, (ch) => (
            { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
        ));
    }

    function isConversationsPath(pathname) {
        return /^\/conversations(?:\/|$)/.test(pathname || location.pathname);
    }

    // The extension runs on every https site so it can follow users to custom
    // Canvas domains. `/conversations` alone is not proof of Canvas: require
    // the layout markers every Canvas page ships (the server-rendered shell,
    // not the inbox app, so this holds even before Canvas' React bundle runs).
    function looksLikeCanvasPage() {
        if (document.getElementById("application")) return true;
        if (document.getElementById("global_nav_conversations_link")) return true;
        if (document.getElementById("global_nav_dashboard_link")) return true;
        if (document.querySelector(".ic-app-header, .ic-app-nav-toggle-and-crumbs, #global_nav")) return true;
        try {
            if (typeof crExtensionActive !== "undefined" && crExtensionActive) return true;
        } catch (_) { /* not a Canvas page */ }
        return false;
    }

    function csrfToken() {
        try {
            return decodeURIComponent((document.cookie.match("(^|;) *_csrf_token=([^;]*)") || [])[2] || "");
        } catch (_) {
            return "";
        }
    }

    function pageFetch(url, init) {
        const opts = { credentials: "include", cache: "no-store", ...init };
        try {
            if (typeof content !== "undefined" && content && typeof content.fetch === "function") {
                return content.fetch(url, opts);
            }
        } catch (_) { /* Chrome has no `content` global */ }
        return fetch(url, opts);
    }

    async function errorMessage(response) {
        let text = "";
        try {
            const data = await response.clone().json();
            if (data && Array.isArray(data.errors) && data.errors.length) {
                text = data.errors.map((error) => (
                    typeof error === "string" ? error : (error && (error.message || error.error)) || ""
                )).filter(Boolean).join(" ");
            } else if (data && data.message) text = data.message;
        } catch (_) { /* not JSON */ }
        if (!text) {
            try { text = (await response.clone().text()).slice(0, 180); } catch (_) { text = ""; }
        }
        if (response.status === 401 || response.status === 403) {
            return t("mail_auth_error", "Canvas refused the request. Reload the page and sign in again if this keeps happening.");
        }
        return text || t("mail_request_failed", "Canvas rejected the request ({{STATUS}}).").replace("{{STATUS}}", String(response.status));
    }

    async function getJson(url) {
        const response = await pageFetch(url, { headers: { accept: "application/json" } });
        if (!response.ok) throw new Error(await errorMessage(response));
        return response.json();
    }

    // Canvas takes either JSON or form bodies; form encoding is the one every
    // release understands, and it keeps recipients[]/attachment_ids[] obvious.
    async function postForm(path, pairs, method) {
        const body = new URLSearchParams();
        (pairs || []).forEach(([key, value]) => {
            if (value === undefined || value === null) return;
            body.append(key, String(value));
        });
        const response = await pageFetch(domain() + path, {
            method: method || "POST",
            headers: {
                "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
                accept: "application/json",
                "X-CSRF-Token": csrfToken(),
                "X-Requested-With": "XMLHttpRequest",
            },
            body: body.toString(),
        });
        if (!response.ok) {
            // Keep the status: callers need to tell "Canvas refused this" from "the network broke".
            const failure = new Error(await errorMessage(response));
            failure.status = response.status;
            throw failure;
        }
        if (response.status === 204) return null;
        try { return await response.json(); } catch (_) { return null; }
    }

    function domain() {
        return window.location.origin;
    }

    function nextPageUrl(linkHeader) {
        if (!linkHeader) return null;
        const match = linkHeader.split(",").map((part) => part.trim()).find((part) => /rel="next"/.test(part));
        if (!match) return null;
        const url = match.match(/<([^>]+)>/);
        return url ? url[1] : null;
    }

    // The index payload carries far more than the UI draws (authored bodies,
    // permissions, audience, pipeline rows …). A whole cached mailbox of those is
    // what made the overlay expensive, so rows are cut down to the fields used.
    const PREVIEW_MAX_CHARS = 280;
    const PARTICIPANT_KEYS = ["id", "name", "short_name", "full_name", "pronouns", "avatar_url"];
    const CONVERSATION_KEYS = [
        "id", "subject", "last_message", "last_message_at", "last_authored_message_at", "start_at", "created_at",
        "workflow_state", "serverWorkflowState", "starred", "private", "message_count",
        "context_name", "context_code", "avatar_url",
    ];

    function slimParticipants(people) {
        if (!Array.isArray(people)) return [];
        return people.slice(0, 12).map((person) => {
            const out = {};
            if (!person) return out;
            PARTICIPANT_KEYS.forEach((key) => {
                if (person[key] !== undefined) out[key] = person[key];
            });
            return out;
        });
    }

    function slimConversation(conv) {
        if (!conv || conv.id === undefined) return conv;
        const out = {};
        CONVERSATION_KEYS.forEach((key) => {
            if (conv[key] !== undefined) out[key] = conv[key];
        });
        if (typeof out.last_message === "string" && out.last_message.length > PREVIEW_MAX_CHARS) {
            out.last_message = out.last_message.slice(0, PREVIEW_MAX_CHARS);
        }
        out.participants = slimParticipants(conv.participants);
        if (Array.isArray(conv.properties)) out.properties = conv.properties;
        // Messages belong to a single open conversation, never to a list row.
        return out;
    }

    /*
    Fake mail for "hide personal details".

    The mail revamp reads the real inbox, so with that privacy tool on and "fake mail" checked
    the list and every conversation are generated from premade pools instead: nothing real is
    fetched, cached or shown. Counts are capped (30 messages, 8 courses) so the fake inbox stays
    plausible. The seed is the same "fake grade level" seed the rest of the disguise uses, so
    rerolling reshuffles mail along with names and grades.
    */
    const FAKE_MAIL_MAX_MESSAGES = 30;
    const FAKE_MAIL_MAX_COURSES = 8;
    const FAKE_MAIL_SUBJECTS = [
        "Chapter 7 homework", "Lab safety form", "Test reminder", "Missing assignment",
        "Group project groups", "Extra credit opportunity", "Field trip permission slip",
        "Study guide posted", "Office hours this week", "Peer review partners",
        "Late work policy", "Quiz corrections", "Reading for next class", "Project proposal feedback",
        "Unit 4 review session", "Presentation order", "Calculator policy", "Portfolio check-in",
        "Essay draft comments", "Semester grade check", "Make-up work", "Science fair sign-ups",
        "Vocabulary list", "Practice test attached", "Sub plans for Friday", "Welcome to the course",
    ];
    const FAKE_MAIL_BODIES = [
        "Hi! Just a reminder that this is due Friday. Let me know if you have any questions.",
        "Thanks for turning this in early. I left a couple of comments in the rubric.",
        "I posted the study guide in the course files. We will go over it in class on Thursday.",
        "You still have one missing assignment from last week. Please submit it by Monday.",
        "Great work on the last unit! Keep an eye on the calendar for the next check-in.",
        "The lab is on Tuesday, so remember closed-toe shoes and your safety contract.",
        "I moved the deadline to Wednesday because of the assembly. No other changes.",
        "If you want to raise your score, corrections are due before the end of the week.",
        "Here is the group list for the project. Reach out to your partners today.",
        "Parent conferences are next week - sign up through the school portal if you can.",
    ];
    const FAKE_MAIL_PEOPLE = [
        { name: "Ms. Alvarez", pronouns: "she/her" },
        { name: "Mr. Bennett", pronouns: "he/him" },
        { name: "Ms. Cho", pronouns: "she/her" },
        { name: "Mr. Duarte", pronouns: "he/him" },
        { name: "Ms. Ferraro", pronouns: "she/her" },
        { name: "Mr. Gupta", pronouns: "he/him" },
        { name: "Ms. Hollis", pronouns: "she/her" },
        { name: "Mr. Ibarra", pronouns: "he/him" },
    ];
    const FAKE_MAIL_COURSES = [
        "Algebra II", "AP Biology", "Art History", "Chemistry",
        "Creative Writing", "European History", "Physics", "Statistics",
    ];

    const fakeMail = { on: false, count: 12, courses: 4, seed: 0 };

    function clampFakeMail(value, min, max, fallback) {
        const n = parseInt(value, 10);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
    }

    // Called with a storage snapshot, and again from the storage listener.
    function readFakeMailSettings(sync) {
        fakeMail.on = !!(sync && sync.hide_personal_details === true && sync.anon_fake_mail === true);
        fakeMail.count = clampFakeMail(sync && sync.anon_mail_count, 1, FAKE_MAIL_MAX_MESSAGES, 12);
        fakeMail.courses = clampFakeMail(sync && sync.anon_mail_courses, 1, FAKE_MAIL_MAX_COURSES, 4);
        fakeMail.seed = Number(sync && sync.anon_grade_seed) || 0;
    }

    function fakeMailOn() {
        return fakeMail.on === true;
    }

    function fakeMailHash(text) {
        let h = 2166136261;
        const str = String(text);
        for (let i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return h >>> 0;
    }

    // Deterministic pick per (kind, index) so rerolling with a new seed reshuffles everything.
    function fakeMailPick(list, kind, index) {
        return list[fakeMailHash(kind + ":" + index + ":" + fakeMail.seed) % list.length];
    }

    function fakeMailPerson(index) {
        const person = FAKE_MAIL_PEOPLE[fakeMailHash("person:" + index + ":" + fakeMail.seed) % FAKE_MAIL_PEOPLE.length];
        return { id: 900000 + index, name: person.name, short_name: person.name.split(" ").pop(), pronouns: person.pronouns, avatar_url: "" };
    }

    // One conversation row per index, newest first.
    function buildFakeConversation(index) {
        const courseCount = Math.max(1, Math.min(FAKE_MAIL_MAX_COURSES, fakeMail.courses));
        const course = FAKE_MAIL_COURSES[index % courseCount];
        const sender = fakeMailPerson(index);
        const subject = fakeMailPick(FAKE_MAIL_SUBJECTS, "subject", index);
        const body = fakeMailPick(FAKE_MAIL_BODIES, "body", index);
        const minutesAgo = 40 + index * 137;
        const at = new Date(Date.now() - minutesAgo * 60000).toISOString();
        return {
            id: 900000 + index,
            subject,
            last_message: body,
            last_message_at: at,
            created_at: at,
            workflow_state: index % 3 === 1 ? "unread" : "read",
            message_count: 1 + (fakeMailHash("count:" + index + ":" + fakeMail.seed) % 3),
            context_name: course,
            context_code: "course_fake_" + (index % courseCount),
            // Only the other party: the list shows participants other than you, and a fake
            // "you" row would surface in the subject line of every column.
            participants: [sender],
            starred: false,
            private: true,
        };
    }

    function buildFakeList() {
        const count = Math.max(1, Math.min(FAKE_MAIL_MAX_MESSAGES, fakeMail.count));
        const rows = [];
        for (let i = 0; i < count; i++) rows.push(buildFakeConversation(i));
        return sortNewestFirst(rows);
    }

    // Detail for one fake row: a couple of messages between the same people.
    function buildFakeDetail(conv) {
        if (!conv) return null;
        const sender = (conv.participants || [])[0] || fakeMailPerson(0);
        const messages = [];
        const total = Math.max(1, Math.min(3, Number(conv.message_count) || 1));
        for (let i = 0; i < total; i++) {
            const body = i === total - 1
                ? fakeMailPick(FAKE_MAIL_BODIES, "body", Number(String(conv.id).slice(-3)) + 0)
                : fakeMailPick(FAKE_MAIL_BODIES, "body", i + 7);
            messages.push({
                id: Number(conv.id) * 10 + i,
                author_id: sender.id,
                author: { id: sender.id, name: sender.name, pronouns: sender.pronouns },
                body,
                created_at: new Date(new Date(conv.last_message_at).getTime() - (total - 1 - i) * 3600000).toISOString(),
                generated: false,
                attachments: [],
            });
        }
        return { ...conv, participants: conv.participants, messages };
    }

    async function fetchConversationPage(url) {
        const response = await pageFetch(url, { headers: { accept: "application/json" } });
        if (!response.ok) throw new Error(await errorMessage(response));
        const data = await response.json();
        return {
            items: (Array.isArray(data) ? data : []).map(slimConversation),
            next: nextPageUrl(response.headers.get("Link")),
        };
    }

    async function fetchPages(url, maxPages) {
        const all = [];
        let next = url;
        for (let page = 0; page < (maxPages || 1) && next; page++) {
            const response = await pageFetch(next, { headers: { accept: "application/json" } });
            if (!response.ok) throw new Error(await errorMessage(response));
            const data = await response.json();
            if (Array.isArray(data)) all.push(...data);
            else if (data && Array.isArray(data.conversations)) all.push(...data.conversations);
            next = nextPageUrl(response.headers.get("Link"));
        }
        return { items: all, hasMore: !!next };
    }

    // The list cache and the read store are keyed by the user id, so a remembered
    // id lets the first paint come straight out of storage instead of waiting for
    // /users/self to answer. The session itself is still confirmed afterwards.
    function selfStoreKey() {
        return SELF_STORE_PREFIX + encodeURIComponent(location.origin);
    }

    function loadCachedSelfId() {
        if (state.userId) return Promise.resolve(state.userId);
        return new Promise((resolve) => {
            try {
                chrome.storage.local.get(selfStoreKey(), (stored) => {
                    const entry = !chrome.runtime.lastError && stored && stored[selfStoreKey()];
                    if (entry && entry.id) {
                        state.userId = entry.id;
                        // Still revalidate once per page load: the account can change.
                        state.userIdAt = 0;
                    }
                    resolve(state.userId);
                });
            } catch (_) { resolve(null); }
        });
    }

    function rememberSelfId(id) {
        if (!id) return;
        try { chrome.storage.local.set({ [selfStoreKey()]: { id, at: Date.now() } }); } catch (_) { /* extension context gone */ }
    }

    async function ensureSelfId() {
        if (state.userId && Date.now() - state.userIdAt < SELF_TTL_MS) return state.userId;
        try {
            const me = await getJson(domain() + "/api/v1/users/self");
            if (me && me.id) {
                state.userId = me.id;
                state.userIdAt = Date.now();
                rememberSelfId(me.id);
            }
        } catch (_) { /* the labels fall back to plain names */ }
        return state.userId;
    }

    function initials(name) {
        const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return "?";
        return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
    }

    // Dark, low-saturation fills keep the white initials legible for every
    // possible name; the hue wheel produced yellows that failed contrast.
    const AVATAR_COLORS = ["#2f5d8a", "#6a4a8a", "#2b6b5c", "#8a4a5a", "#6b4a1f", "#415b7a", "#5a4a7a", "#3f6b4a"];

    function avatarColor(name) {
        const text = String(name || "");
        let hash = 0;
        for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) % 997;
        return AVATAR_COLORS[hash % AVATAR_COLORS.length];
    }

    function nameHue(name) {
        let hash = 0;
        const text = String(name || "");
        for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) % 360;
        return hash;
    }

    function participantsOf(conv) {
        return (conv && Array.isArray(conv.participants)) ? conv.participants : [];
    }

    function othersOf(conv) {
        const all = participantsOf(conv);
        const others = state.userId ? all.filter((p) => p.id !== state.userId) : all;
        return others.length ? others : all;
    }

    function personName(person) {
        if (!person) return "";
        return person.full_name || person.name || person.short_name || "";
    }

    // Course-wide conversations can have dozens of participants; never dump
    // every name into a row, header, or the reply label.
    function peopleSummary(conv) {
        const names = othersOf(conv).map(personName).filter(Boolean);
        if (!names.length) return conv && conv.context_name ? conv.context_name : t("mail_you", "You");
        if (names.length <= 3) return names.join(", ");
        return names.slice(0, 2).join(", ") + " +" + (names.length - 2);
    }

    function recipientFromPerson(person) {
        return {
            id: person.id,
            name: personName(person) || String(person.id),
            avatar_url: person.avatar_url || "",
            pronouns: person.pronouns || "",
        };
    }

    function personPronouns(person) {
        return person && typeof person.pronouns === "string" ? person.pronouns.trim() : "";
    }

    function defaultReplyRecipients(conv) {
        const participants = participantsOf(conv);
        const messages = Array.isArray(conv.messages) ? conv.messages : [];
        const real = messages.filter((msg) => !msg.generated && msg.author_id !== undefined);
        const lastOther = real.find((msg) => Number(msg.author_id) !== Number(state.userId));
        if (lastOther) {
            const person = participants.find((item) => Number(item.id) === Number(lastOther.author_id));
            return [person ? recipientFromPerson(person) : {
                id: lastOther.author_id,
                name: messageAuthorName(lastOther, conv),
                avatar_url: "",
            }];
        }
        const others = participants.filter((person) => Number(person.id) !== Number(state.userId));
        if (others.length) return others.map(recipientFromPerson);
        const lastReal = real[0];
        if (lastReal) {
            const person = participants.find((item) => Number(item.id) === Number(lastReal.author_id));
            if (person) return [recipientFromPerson(person)];
        }
        return participants.map(recipientFromPerson);
    }

    function conversationName(conv) {
        if (!conv) return "";
        const others = othersOf(conv);
        const names = others.map(personName).filter(Boolean);
        if (names.length) {
            if (names.length > 4 && conv.context_name) return conv.context_name;
            if (names.length > 3) return names.slice(0, 2).join(", ") + " +" + (names.length - 2);
            return names.join(", ");
        }
        if (conv.private === false && conv.context_name) return conv.context_name;
        return t("mail_you", "You");
    }

    function conversationAvatar(conv) {
        if (!conv) return "";
        if (conv.avatar_url) return conv.avatar_url;
        const first = othersOf(conv)[0];
        return (first && first.avatar_url) || "";
    }

    function convTimestamp(conv) {
        if (!conv) return 0;
        // Canvas reports last_message_at as null until somebody replies, so a message you just
        // sent has no date here - it used to sort to the very bottom of Sent (and past the
        // initial render limit, which is why it looked like it had never been sent).
        const raw = conv.last_message_at || conv.last_authored_message_at || conv.start_at || conv.created_at || null;
        const time = raw ? new Date(raw).getTime() : 0;
        return Number.isFinite(time) ? time : 0;
    }

    function sortNewestFirst(list) {
        return list.slice().sort((a, b) => convTimestamp(b) - convTimestamp(a));
    }

    // Locally remembered read state wins over Canvas' own workflow_state while no
    // newer message has arrived: the API regularly keeps reporting a
    // conversation as unread after it was opened (and sometimes keeps counting
    // it in unread_count), which is what made rows and badges disagree.
    function isUnread(conv) {
        if (!conv) return false;
        const override = readOverrideFor(conv);
        if (override) return override === "unread";
        return (conv.serverWorkflowState || conv.workflow_state) === "unread";
    }

    function isArchived(conv) {
        return !!conv && (conv.serverWorkflowState || conv.workflow_state) === "archived";
    }

    function hasAttachments(conv) {
        const props = (conv && conv.properties) || [];
        return Array.isArray(props) && props.some((p) => String(p).toLowerCase() === "attachments");
    }

    // Gmail-ish list timestamps: time today, "Mon D" this year, "M/D/YY" after.
    function listTime(value) {
        const date = value ? new Date(value) : null;
        if (!date || isNaN(date.getTime())) return "";
        const now = new Date();
        const sameDay = date.toDateString() === now.toDateString();
        if (sameDay) return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
        if (date.getFullYear() === now.getFullYear()) return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
        return date.toLocaleDateString(undefined, { year: "2-digit", month: "numeric", day: "numeric" });
    }

    function fullTime(value) {
        const date = value ? new Date(value) : null;
        if (!date || isNaN(date.getTime())) return "";
        return date.toLocaleString(undefined, {
            weekday: "short", year: "numeric", month: "short", day: "numeric",
            hour: "numeric", minute: "2-digit",
        });
    }

    function shortRelative(value) {
        const date = value ? new Date(value) : null;
        if (!date || isNaN(date.getTime())) return "";
        const diff = Date.now() - date.getTime();
        const minutes = Math.round(diff / 60000);
        if (minutes < 1) return t("mail_just_now", "just now");
        if (minutes < 60) return t("mail_min_ago", "{{N}}m ago").replace("{{N}}", String(minutes));
        const hours = Math.round(minutes / 60);
        if (hours < 24) return t("mail_hour_ago", "{{N}}h ago").replace("{{N}}", String(hours));
        const days = Math.round(hours / 24);
        if (days < 7) return t("mail_day_ago", "{{N}}d ago").replace("{{N}}", String(days));
        return listTime(value);
    }

    function formatMessageTime(value) {
        const date = value ? new Date(value) : null;
        if (!date || isNaN(date.getTime())) return "";
        const dateText = date.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
        const timeText = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
        const absolute = dateText + " at " + timeText;
        const diff = Date.now() - date.getTime();
        // Relative help is useful for recent mail; older messages keep only the stamp.
        if (Math.abs(diff) <= 30 * 24 * 60 * 60 * 1000) {
            const relative = getRelativeDate(date, true).time;
            const relativeText = diff >= 0
                ? t("relative_ago", "{{TIME}} ago").replace("{{TIME}}", relative)
                : t("relative_in", "in {{TIME}}").replace("{{TIME}}", relative);
            return absolute + " (" + relativeText + ")";
        }
        return absolute;
    }

    function quoteLineText(segment) {
        return segment
            .replace(/<[^>]*>/g, " ")
            .replace(/&gt;/gi, ">")
            .replace(/&nbsp;/gi, " ")
            .trim();
    }

    function collapseQuotedHtml(html) {
        // Split into line-ish units first, so text that follows the quoted run
        // stays outside the collapsed block instead of being swallowed with it.
        const parts = html.split(/(<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/blockquote>|<\/h[1-6]>)/i);
        const units = [];
        for (let i = 0; i < parts.length; i += 2) {
            units.push({ html: parts[i] + (parts[i + 1] || ""), text: quoteLineText(parts[i]) });
        }
        const start = units.findIndex((unit) => unit.text.startsWith(">"));
        if (start < 0) return html;
        let end = start;
        while (end + 1 < units.length) {
            const next = units[end + 1];
            if (!next.text || next.text.startsWith(">")) { end++; continue; }
            break;
        }
        const quoted = units.slice(start, end + 1).map((unit) => unit.html).join("");
        if (!quoted) return html;
        const before = units.slice(0, start).map((unit) => unit.html).join("");
        const after = units.slice(end + 1).map((unit) => unit.html).join("");
        const tag = /<(?:p|div|li|blockquote|h[1-6])[\s>]/i.test(quoted) ? "div" : "span";
        return before
            + `<${tag} class="cr-mail-quoted-wrap">`
            + '<a href="#" class="cr-mail-show-quoted" data-action="show-quoted">' + esc(t("mail_show_quoted", "Show quoted text")) + "</a>"
            + `<${tag} class="cr-mail-quoted" hidden>${quoted}</${tag}></${tag}>`
            + after;
    }

    function newlinesToBreaks(doc) {
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        nodes.forEach((node) => {
            if (!/\r?\n/.test(node.nodeValue)) return;
            if (!node.nodeValue.trim()) return;
            const parent = node.parentElement;
            if (parent && /^(PRE|CODE|TEXTAREA)$/.test(parent.tagName)) return;
            const parts = node.nodeValue.split(/\r?\n/);
            const fragment = doc.createDocumentFragment();
            parts.forEach((part, index) => {
                if (index) fragment.appendChild(doc.createElement("br"));
                fragment.appendChild(doc.createTextNode(part));
            });
            node.parentNode.replaceChild(fragment, node);
        });
    }

    // Message HTML is authored in Canvas and shown here in the same origin, but
    // it is still user content: drop scriptable nodes/attributes and force links
    // to open in a new tab before it touches innerHTML.
    // Only schemes that can never execute script. Anything relative is allowed
    // (Canvas stores links like /courses/1/files/2); data: is allowed for
    // images only. The value is decoded by the DOM parser already, so control
    // characters must be stripped before the scheme check: "java\tscript:" is
    // parsed as javascript: by the browser.
    function safeUrl(value, allowDataImage) {
        const raw = String(value || "").trim();
        if (!raw) return "";
        const cleaned = raw.replace(/[\u0000-\u0020\u007f-\u00a0]+/g, "");
        const scheme = cleaned.match(/^([a-z][a-z0-9+.-]*):/i);
        if (scheme) {
            const name = scheme[1].toLowerCase();
            if (name === "http" || name === "https" || name === "mailto" || name === "tel") return raw;
            if (allowDataImage && /^data:image\//i.test(cleaned)) return raw;
            return "";
        }
        return raw;
    }

    function sanitizeMessageHtml(html) {
        if (!html) return "";
        const raw = String(html);
        // Canvas stores bodies as HTML, but some integrations (and our own plain
        // textarea replies) submit text with newlines. Honour those without
        // letting the text run together.
        if (!/<[a-z!/]/i.test(raw)) return collapseQuotedHtml(esc(raw).replace(/\r?\n/g, "<br>"));
        const doc = new DOMParser().parseFromString(raw, "text/html");
        // SVG/MathML can carry script through SMIL <set>/<animate> and friends,
        // so the whole namespace is dropped rather than hand-picked.
        doc.querySelectorAll("script,style,link,meta,title,base,iframe,frame,object,embed,form,input,button,textarea,select,option,svg,math,foreignObject,foreignobject,set,animate,animateMotion,animatemotion,animateTransform,animatetransform,mpath,use").forEach((node) => node.remove());
        doc.querySelectorAll("*").forEach((el) => {
            Array.from(el.attributes).forEach((attr) => {
                const name = attr.name.toLowerCase();
                const value = String(attr.value || "");
                // id/name would let a message clobber the mail client's own ids
                // or shadow form fields; style could cover the whole overlay.
                if (name.startsWith("on") || name.startsWith("aria-") || name.startsWith("data-") ||
                    name === "srcdoc" || name === "formaction" ||
                    name === "id" || name === "name" || name === "style" || name === "class" ||
                    name === "role" || name === "tabindex" || name === "contenteditable" ||
                    name === "autofocus" || name === "draggable") {
                    el.removeAttribute(attr.name);
                    return;
                }
                if (name === "href" || name === "xlink:href" || name === "action" || name === "src") {
                    if (!safeUrl(value, name === "src")) el.removeAttribute(attr.name);
                }
            });
            if (el.tagName === "A") {
                el.setAttribute("target", "_blank");
                el.setAttribute("rel", "noopener noreferrer");
            }
            if (el.tagName === "IMG") {
                el.setAttribute("loading", "lazy");
                el.setAttribute("referrerpolicy", "no-referrer");
            }
        });
        newlinesToBreaks(doc);
        return collapseQuotedHtml(doc.body.innerHTML);
    }

    function messageAuthorName(msg, conv) {
        const person = participantsOf(conv).find((p) => p.id === msg.author_id);
        if (person) return personName(person);
        if (state.userId && msg.author_id === state.userId) return t("mail_you", "You");
        return t("mail_someone", "Someone");
    }

    function messageAuthorAvatar(msg, conv) {
        const person = participantsOf(conv).find((p) => p.id === msg.author_id);
        return (person && person.avatar_url) || "";
    }

    function messageIsMine(msg) {
        return !!state.userId && msg.author_id === state.userId;
    }

    function avatarHtml(name, url, extraClass) {
        const cls = "cr-mail-avatar" + (extraClass ? " " + extraClass : "");
        const label = initials(name);
        const style = `--cr-mail-avatar-bg:${avatarColor(name)}`;
        if (url) {
            // Lazy decoding matters: a long list with synchronous avatars keeps every
            // decoded bitmap around and blocks painting while it does it.
            return `<span class="${cls}" style="${style}" data-initials="${esc(label)}"><img src="${esc(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"></span>`;
        }
        return `<span class="${cls}" style="${style}" data-initials="${esc(label)}" aria-hidden="true">${esc(label)}</span>`;
    }

    function icon(name, size) {
        const s = size || 18;
        const open = `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">`;
        switch (name) {
            case "inbox":
                return open + '<path d="M4 5h16v11H4z"/><path d="M4 13h5l1 2h4l1-2h5"/>' + "</svg>";
            case "dot":
                return open + '<circle cx="12" cy="12" r="5" fill="currentColor" stroke="none"/>' + "</svg>";
            case "star":
                return open + '<path d="M12 3.5l2.6 5.5 5.9.8-4.3 4.2 1 5.9-5.2-2.9-5.2 2.9 1-5.9L3.5 9.8l5.9-.8z"/>' + "</svg>";
            case "star-filled":
                return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5l2.6 5.5 5.9.8-4.3 4.2 1 5.9-5.2-2.9-5.2 2.9 1-5.9L3.5 9.8l5.9-.8z"/></svg>`;
            case "send":
                return open + '<path d="M21 3L10 14"/><path d="M21 3l-7 18-4-7-7-4z"/>' + "</svg>";
            case "archive":
                return open + '<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 001 1h12a1 1 0 001-1V8"/><path d="M10 12h4"/>' + "</svg>";
            case "reply":
                return open + '<path d="M9 14L4 9l5-5"/><path d="M4 9h8a7 7 0 017 7v3"/>' + "</svg>";
            case "forward":
                return open + '<path d="M15 14l5-5-5-5"/><path d="M20 9h-8a7 7 0 00-7 7v3"/>' + "</svg>";
            case "compose":
                return open + '<path d="M4 20h4l10.5-10.5a2.1 2.1 0 00-3-3L5 17v3z"/><path d="M13.5 5.5l3 3"/>' + "</svg>";
            case "refresh":
                return open + '<path d="M20 11a8 8 0 10-2.3 5.7"/><path d="M20 4v7h-7"/>' + "</svg>";
            case "search":
                return open + '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/>' + "</svg>";
            case "back":
                return open + '<path d="M15 18l-6-6 6-6"/>' + "</svg>";
            case "trash":
                return open + '<path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/><path d="M10 11v6M14 11v6"/>' + "</svg>";
            case "mail-open":
                return open + '<path d="M3 8l9 6 9-6"/><rect x="3" y="5" width="18" height="14" rx="2"/>' + "</svg>";
            case "mail":
                return open + '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>' + "</svg>";
            case "paperclip":
                return open + '<path d="M20.5 11.5l-8.8 8.8a5 5 0 01-7.1-7.1l9-9a3.4 3.4 0 014.8 4.8l-9 9a1.8 1.8 0 01-2.5-2.5l8.3-8.3"/>' + "</svg>";
            case "close":
                return open + '<path d="M6 6l12 12M18 6L6 18"/>' + "</svg>";
            case "chevron":
                return open + '<path d="M9 6l6 6-6 6"/>' + "</svg>";
            case "menu":
                return open + '<path d="M4 7h16M4 12h16M4 17h16"/>' + "</svg>";
            case "check":
                return open + '<path d="M4 12.5l5 5L20 6.5"/>' + "</svg>";
            default:
                return open + '<circle cx="12" cy="12" r="8"/>' + "</svg>";
        }
    }

    // Pick near-black or white for text sitting on the theme's accent colour.
    // Reading --bcbackground-0 is not reliable: themes ship both dark and light
    // "dark mode" presets, so measure the accent itself and keep the better ratio.
    function applyAccentInk() {
        if (!root) return;
        try {
            const probe = document.createElement("span");
            probe.style.cssText = "position:absolute;left:-9999px;top:0;width:0;height:0;";
            probe.style.color = "var(--cr-mail-accent)";
            root.appendChild(probe);
            const rgb = getComputedStyle(probe).color;
            probe.remove();
            const match = rgb.match(/rgba?\(([^)]+)\)/);
            if (!match) return;
            const [r, g, b] = match[1].split(",").slice(0, 3).map((part) => parseFloat(part) / 255);
            const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
            const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
            const white = 1.05 / (luminance + 0.05);
            const black = (luminance + 0.05) / 0.05;
            root.style.setProperty("--cr-mail-on-accent", white >= black ? "#ffffff" : "#0b1014");
        } catch (_) { /* keep the CSS fallback */ }
    }

    // ---------------------------------------------------------------------
    // Layout: sit inside Canvas' content column so the native / Better
    // Sidebar stays visible and interactive.
    // ---------------------------------------------------------------------
    function mailContentElement() {
        return document.getElementById("content")
            || document.getElementById("not_right_side")
            || document.getElementById("content-wrapper");
    }

    function positionMailOverContent() {
        if (!root) return;
        const content = mailContentElement();
        if (!content) {
            ["left", "top", "width", "height", "right", "bottom"].forEach((prop) => root.style.removeProperty(prop));
            return;
        }
        const rect = content.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const left = Math.max(0, Math.round(rect.left));
        const top = Math.max(0, Math.round(rect.top));
        root.style.setProperty("left", left + "px");
        root.style.setProperty("top", top + "px");
        root.style.setProperty("width", Math.max(0, Math.round(rect.width)) + "px");
        root.style.setProperty("height", Math.max(0, Math.round(rect.height)) + "px");
        root.style.setProperty("right", "auto");
        root.style.setProperty("bottom", "auto");
    }

    // Styles page > Inbox opacity / blur. The overlay's background and backdrop-filter are
    // written inline with !important, so these have to be applied here: a stylesheet rule
    // (even with !important) loses to an inline one.
    const MAIL_GLASS_DEFAULTS = { opacity: 100, blur: 2 };

    function clampNumber(value, fallback, max) {
        const number = Number(value);
        if (!Number.isFinite(number)) return fallback;
        return Math.max(0, Math.min(max, number));
    }

    function readMailGlass(sync) {
        state.mailOpacity = clampNumber(sync && sync.mail_opacity, MAIL_GLASS_DEFAULTS.opacity, 100);
        state.mailBlur = clampNumber(sync && sync.mail_blur, MAIL_GLASS_DEFAULTS.blur, 30);
    }

    // The native content column carries the themed glass surface (custom
    // background tint + blur). Copy it onto the overlay, then hide the native
    // column so its inbox cannot show through the glass.
    function copyContentSurface() {
        if (!root) return;
        const content = mailContentElement();
        if (!content) {
            root.style.removeProperty("background");
            root.style.removeProperty("backdrop-filter");
            root.style.removeProperty("-webkit-backdrop-filter");
            return;
        }
        const cs = getComputedStyle(content);
        const transparent = cs.backgroundImage === "none"
            && /rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)/.test(cs.backgroundColor);
        // --cr-mail-bg is tinted by --cr-mail-alpha (set from the Inbox opacity slider), so
        // using it turns the overlay see-through over the wallpaper. Below 100% that has to
        // win even when the content column still reports an opaque colour.
        const glassed = state.mailOpacity < 100;
        root.style.setProperty("background", (transparent || glassed) ? "var(--cr-mail-bg)" : cs.background, "important");
        // The slider is absolute: 0 means no blur. Falling back to the content column's
        // blur here made 0 render as the page's own blur (bg_blur, 8px by default), which
        // is why "0px" looked like ~9px.
        const blur = state.mailBlur > 0 ? "blur(" + state.mailBlur + "px)" : "none";
        root.style.setProperty("backdrop-filter", blur, "important");
        root.style.setProperty("-webkit-backdrop-filter", blur, "important");
        // The overlay is the whole mail surface: no rounded corners, even when
        // Canvas' own content column is rounded by a theme.
        root.style.setProperty("border-radius", "0px", "important");
    }

    // Canvas' content column can still be unlaid-out (or missing) when the overlay
    // mounts, which left the inbox covering the whole viewport for up to a second
    // before it snapped into place. Follow the layout frame by frame until the
    // overlay has real geometry, then keep it hidden no longer than a second.
    function settleMailGeometry() {
        if (!root) return;
        const started = Date.now();
        const step = () => {
            if (!mounted || !root) return;
            positionMailOverContent();
            if (root.style.getPropertyValue("width")) {
                root.style.removeProperty("visibility");
                copyContentSurface();
                return;
            }
            if (Date.now() - started > 1200) {
                root.style.removeProperty("visibility");
                copyContentSurface();
                return;
            }
            requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }

    function refreshMailChrome() {
        if (!root) return;
        positionMailOverContent();
        copyContentSurface();
    }

    function scheduleMailChromeRefresh() {
        refreshMailChrome();
        clearTimeout(surfaceTimer);
        surfaceTimer = setTimeout(refreshMailChrome, 90);
    }

    function startGeometryWatch() {
        stopGeometryWatch();
        const content = mailContentElement();
        watchedContent = content;
        if (window.ResizeObserver && content) {
            mailResizeObserver = new ResizeObserver(() => positionMailOverContent());
            mailResizeObserver.observe(content);
            const sidebar = document.getElementById("better-sidebar-container");
            if (sidebar) mailResizeObserver.observe(sidebar);
        }
        window.addEventListener("resize", positionMailOverContent);
    }

    function stopGeometryWatch() {
        if (mailResizeObserver) {
            try { mailResizeObserver.disconnect(); } catch (_) { /* already gone */ }
            mailResizeObserver = null;
        }
        window.removeEventListener("resize", positionMailOverContent);
        watchedContent = null;
    }

    function ensureGeometryWatch() {
        const content = mailContentElement();
        if (content && content !== watchedContent) startGeometryWatch();
    }

    // ---------------------------------------------------------------------
    // Mount / unmount
    // ---------------------------------------------------------------------
    function buildShell() {
        // A fresh shell has an empty rail and list, so the "nothing changed"
        // shortcuts used by renderRail/renderList must not carry over.
        state.railSignature = "";
        state.listHtml = "";
        state.listTitleHtml = "";
        const el = document.createElement("div");
        el.id = ROOT_ID;
        el.className = "cr-mail";
        el.setAttribute("role", "application");
        el.setAttribute("aria-label", t("canvas_mail", "Canvas Mail Refined"));
        el.innerHTML = `
            <div class="cr-mail-shell">
                <aside class="cr-mail-rail" id="cr-mail-rail" aria-label="${esc(t("mail_folders", "Folders"))}"></aside>
                <section class="cr-mail-listpane" aria-label="${esc(t("mail_conversations", "Conversations"))}">
                    <div class="cr-mail-listhead">
                        <button type="button" class="cr-mail-icon-btn cr-mail-rail-toggle" data-action="toggle-rail" title="${esc(t("mail_folders", "Folders"))}" aria-label="${esc(t("mail_folders", "Folders"))}">${icon("menu", 17)}</button>
                        <label class="cr-mail-search">
                            ${icon("search", 16)}
                            <input id="cr-mail-search" type="search" autocomplete="off" spellcheck="false" placeholder="${esc(t("mail_search", "Search mail"))}">
                        </label>
                    </div>
                    <div class="cr-mail-list-title" id="cr-mail-list-title"></div>
                    <div class="cr-mail-list" id="cr-mail-list"></div>
                </section>
                <section class="cr-mail-reader" id="cr-mail-reader" aria-label="${esc(t("mail_reading_pane", "Reading pane"))}"></section>
            </div>
            <div class="cr-mail-modal-host" id="cr-mail-modal-host"></div>
            <div class="cr-mail-toasts" id="cr-mail-toasts" role="status" aria-live="polite"></div>
        `;
        bindRootEvents(el);
        const listScroller = el.querySelector("#cr-mail-list");
        if (listScroller) {
            listScroller.addEventListener("scroll", () => {
                if (listScroller.scrollTop + listScroller.clientHeight >= listScroller.scrollHeight - 180) {
                    loadMoreList();
                    return;
                }
                // Back at the top after a long scroll: drop the rows that are far
                // below the viewport instead of keeping them (and their avatars)
                // rendered for the whole session.
                if (listScroller.scrollTop <= 0 && state.listRenderLimit > LIST_INITIAL_RENDER * 3 && !state.search.trim() && !state.context) {
                    state.listRenderLimit = LIST_INITIAL_RENDER;
                    renderList();
                }
            }, { passive: true });
        }
        return el;
    }

    // content.js' page-wide entrance animation sets opacity:0/translateY on every
    // element while it waits for Canvas to settle. Mounting inside that window can
    // leave the overlay invisible or offset if the transition never runs (paused or
    // occluded tab), so wait for the animation classes to be gone first.
    function entranceAnimationActive() {
        const cl = document.documentElement.classList;
        return cl.contains("cr-anim-entrance-prep") || cl.contains("cr-anim-entrance") || cl.contains("cr-anim-stagger");
    }

    // The entrance animation is class-driven, so every element created while it is
    // still running fades in — a repaint during boot (cached list, then the newest
    // page, then the sync landing) replayed the whole fade. Containers therefore
    // animate their items exactly once per mount.
    function settleContainerAnimation(container) {
        if (!container || !state.animIn) return;
        const status = container.dataset.crAnimItems;
        // Already painted and animated once: later repaints must not replay it.
        if (status === "1") {
            container.classList.add("cr-mail-anim-settled");
            return;
        }
        // Repainted before the browser ever painted the previous items (same
        // frame, e.g. cache + newest page): that fade never showed, so let the
        // fresh rows animate normally.
        if (status === "pending") return;
        container.dataset.crAnimItems = "pending";
        requestAnimationFrame(() => {
            if (container.isConnected && container.dataset.crAnimItems === "pending") {
                container.dataset.crAnimItems = "1";
            }
        });
    }

    function applyMailAnimation() {
        if (!root) return;
        root.classList.remove("cr-mail-anim-in", "cr-mail-stagger-in", "cr-mail-anim-done");
        // A deliberate re-trigger may animate the items again.
        root.querySelectorAll(".cr-mail-anim-settled").forEach((el) => el.classList.remove("cr-mail-anim-settled"));
        root.querySelectorAll("[data-cr-anim-items]").forEach((el) => { delete el.dataset.crAnimItems; });
        clearTimeout(mailAnimDoneTimer);
        if (!state.animIn) return;
        root.classList.add("cr-mail-anim-in");
        if (state.animStagger) root.classList.add("cr-mail-stagger-in");
        void root.offsetWidth;
        // Safety net: if the tab is occluded and Chrome freezes the animation at
        // frame 0, force the final visible state after the animation window.
        mailAnimDoneTimer = setTimeout(() => {
            if (root) root.classList.add("cr-mail-anim-done");
        }, state.animStagger ? 2400 : 1000);
    }

    function cancelEntranceTransitions() {
        if (!root) return;
        try {
            root.getAnimations({ subtree: true }).forEach((animation) => {
                if (animation.constructor && animation.constructor.name === "CSSTransition") animation.cancel();
            });
        } catch (_) { /* Web Animations unavailable: the CSS exclusions still apply */ }
    }

    function mount() {
        if (mounted || !enabled || !isConversationsPath() || !document.body || !looksLikeCanvasPage()) return;
        // A quick compose left open on this page would keep the root id the inbox needs.
        if (quickRoot) closeQuickCompose();
        if (!root || !document.body.contains(root)) {
            root = buildShell();
            document.body.appendChild(root);
        }
        document.documentElement.classList.add(HTML_CLASS);
        document.documentElement.classList.remove("cr-mail-pending");
        // Only the content column is ours; leave the Better/native sidebar and
        // global chrome interactive. visibility:hidden (CSS) takes the native
        // inbox out of paint and tab order without altering its geometry.
        const nativeContent = document.getElementById("content");
        if (nativeContent) nativeContent.setAttribute("inert", "");
        if (!state.savedTitle) state.savedTitle = document.title;
        document.title = t("canvas_mail", "Canvas Mail Refined");
        mounted = true;
        // Exactly one entrance animation per mount: replaying it when the list
        // arrives faded the whole UI in twice.
        applyMailAnimation();
        document.addEventListener("keydown", onKeydown, true);
        document.addEventListener("visibilitychange", onVisibilityChange);
        start();
        renderAll();
        positionMailOverContent();
        copyContentSurface();
        if (!root.style.getPropertyValue("width")) {
            // Nothing to position against yet: stay invisible instead of flashing a
            // full-viewport inbox, and reveal as soon as the column is measurable.
            root.style.setProperty("visibility", "hidden");
            settleMailGeometry();
        }
        startGeometryWatch();
        cancelEntranceTransitions();
        applyAccentInk();
        if (state.activeContextsOnly) loadActiveContexts();
        loadCourseDirectory();
        loadCourseColors();
        consumePendingRecipient();
        // content.js applies the saved dark preset and wallpaper from async
        // storage reads; re-measure once those land.
        [120, 600, 1800, 3200].forEach((ms) => setTimeout(() => {
            applyAccentInk();
            refreshMailChrome();
        }, ms));
    }

    function unmount() {
        document.documentElement.classList.remove(HTML_CLASS);
        document.documentElement.classList.remove("cr-mail-pending");
        const nativeContent = document.getElementById("content");
        if (nativeContent) nativeContent.removeAttribute("inert");
        if (state.savedTitle !== null) {
            document.title = state.savedTitle;
            state.savedTitle = null;
        }
        stopGeometryWatch();
        document.removeEventListener("keydown", onKeydown, true);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        mounted = false;
        if (!root) return;
        try { root.remove(); } catch (_) { /* already gone */ }
        root = null;
        clearTimeout(listSearchTimer);
        clearTimeout(recipientTimer);
        clearTimeout(replyRecipientTimer);
        clearTimeout(entranceWaitTimer);
        clearTimeout(surfaceTimer);
        clearTimeout(toastTimer);
        clearTimeout(state.skeletonTimer);
        state.skeletonGraceUntil = 0;
        clearInterval(unreadTimer);
        clearInterval(refreshAgeTimer);
        unreadTimer = 0;
        refreshAgeTimer = 0;
        state.compose = null;
        state.mobileReader = false;
        state.confirmDelete = null;
        state.openId = null;
        state.detail = null;
        state.lastReply = "";
        // Leaving the inbox must not keep a whole cached mailbox (and the markup
        // string of its rows) alive for the rest of the page's life; both are
        // re-read from storage on the next visit.
        state.list = [];
        state.sortedList = null;
        state.listVersion++;
        state.listLoaded = false;
        state.listComplete = false;
        state.listHtml = "";
        state.listTitleHtml = "";
        state.railSignature = "";
        state.unreadIds = null;
        state.search = "";
        state.context = "";
    }

    function syncMountState() {
        if (enabled) {
            if (isConversationsPath()) mount();
            else unmount();
        } else {
            unmount();
        }
    }

    // Coming back to the tab is the moment the cached list is most likely stale.
    function onVisibilityChange() {
        if (document.hidden || !mounted) return;
        flushReadPushes();
        if (Date.now() - (state.lastRefreshAt || 0) > AUTO_REFRESH_MS) refreshCurrentFolder();
    }

    function startUnreadTimer() {
        clearInterval(unreadTimer);
        unreadTimer = setInterval(() => {
            if (document.hidden || !mounted) return;
            loadUnreadCount();
            flushReadPushes();
            // Keep the cache warm without refetching everything: a silent folder
            // refresh merges the newest page and only re-walks the mailbox when
            // the cache is old.
            if (!state.listLoading && !state.listSyncing && !state.compose &&
                Date.now() - (state.lastRefreshAt || 0) > AUTO_REFRESH_MS) {
                loadFolder(state.folder, { silent: state.list.length > 0, keepFilters: true });
            }
        }, 120 * 1000);
        clearInterval(refreshAgeTimer);
        refreshAgeTimer = setInterval(updateRefreshAge, 10000);
    }

    function start() {
        startUnreadTimer();
        if (state.ready) {
            loadUnreadCount();
            loadFolder(state.folder);
            flushReadPushes();
            const deepId = idFromLocation();
            if (deepId) openConversationById(deepId, true);
            return;
        }
        state.ready = true;
        state.listLoading = true;
        // Give the cached list a moment to paint before placeholders are shown.
        state.skeletonGraceUntil = Date.now() + 150;
        clearTimeout(state.skeletonTimer);
        state.skeletonTimer = setTimeout(() => {
            if (mounted) renderList();
        }, 160);
        renderList();
        (async () => {
            // Nothing here waits on the network: the remembered user id unlocks the
            // cached inbox, which paints while the session is confirmed and the
            // newest page is fetched.
            await loadCachedSelfId();
            if (!mounted) return;
            // Null only when this account has never been seen on this origin.
            const startId = state.userId;
            // Read state is keyed per user, so it is loaded once the user id is known.
            // It is not awaited either: overrides land on top when storage answers.
            loadReadStore();
            loadUnreadCount();
            loadFolder(state.folder);
            ensureSelfId().then((id) => {
                if (!mounted || !id) return;
                if (startId && Number(startId) === Number(id)) return;
                // First run or a different account: the cache and the read state are
                // namespaced by user id, so pick up this account's copies now.
                loadReadStore();
                loadFolder(state.folder, { keepFilters: true });
            });
            const deepId = idFromLocation();
            if (deepId) openConversationById(deepId, true);
            flushReadPushes();
        })();
    }

    function idFromLocation() {
        const pathMatch = location.pathname.match(/^\/conversations\/(\d+)(?:\/|$)/);
        if (pathMatch) return Number(pathMatch[1]);
        const query = new URLSearchParams(location.search);
        const q = query.get("conversation") || query.get("id");
        if (q && /^\d+$/.test(q)) return Number(q);
        const hash = (location.hash || "").replace(/^#/, "");
        const hashMatch = hash.match(/(?:conversation|conversations?[=/])(\d+)/i) || hash.match(/^\/(\d+)$/);
        if (hashMatch) return Number(hashMatch[1]);
        return null;
    }

    function renderAll() {
        if (!root) return;
        renderRail();
        renderList();
        renderReader();
        renderCompose();
        const search = root.querySelector("#cr-mail-search");
        if (search && search.value !== state.search) search.value = state.search;
        // renderAll() runs on every refresh: the body index is a full storage read, so it
        // is filled once and then kept current by writeMailCache().
        if (!bodiesIndexed) {
            bodiesIndexed = true;
            indexCachedBodies();
        }
        root.classList.toggle("cr-mail-rail-open", state.railOpen);
        root.classList.toggle("cr-mail-mobile-reader", state.mobileReader && !!state.openId);
    }

    function updateRefreshAge() {
        if (!root) return;
        const el = root.querySelector("#cr-mail-refresh-age");
        if (!el) return;
        if (!state.lastRefreshAt) {
            el.textContent = "";
            el.removeAttribute("title");
            return;
        }
        const seconds = Math.max(0, Math.round((Date.now() - state.lastRefreshAt) / 1000));
        let value;
        if (seconds < 5) value = t("mail_just_now", "just now");
        else if (seconds < 60) value = seconds + "s";
        else if (seconds < 3600) value = Math.floor(seconds / 60) + "m";
        else value = Math.floor(seconds / 3600) + "h";
        el.textContent = value;
        el.title = t("mail_last_refresh", "Last refreshed {{TIME}} ago").replace("{{TIME}}", value);
    }

    function showToast(text, tone) {
        if (!root) return;
        const host = root.querySelector("#cr-mail-toasts");
        if (!host) return;
        host.innerHTML = `<div class="cr-mail-toast${tone === "error" ? " is-error" : ""}">${esc(text)}</div>`;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { host.innerHTML = ""; }, tone === "error" ? 6000 : 3200);
    }

    // Quick compose removes its overlay on success, taking the mail toast with it - so the
    // confirmation goes straight onto the page.
    function showPageToast(text, tone) {
        if (!text) return;
        try {
            const el = document.createElement("div");
            el.className = "cr-mail-toast" + (tone === "error" ? " is-error" : "");
            el.style.cssText = "position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:2147483100;"
                + "max-width:min(560px,90vw);padding:11px 16px;border-radius:10px;background:#1f2430;color:#fff;"
                + "font:600 13px/1.35 system-ui,-apple-system,sans-serif;box-shadow:0 10px 28px rgba(0,0,0,.3);text-align:center;";
            el.textContent = text;
            document.body.appendChild(el);
            setTimeout(() => { try { el.remove(); } catch (_) { /* gone */ } }, tone === "error" ? 6000 : 3200);
        } catch (_) { /* nothing to show it with */ }
    }

    function folderLabel(id) {
        const found = FOLDERS.find((folder) => folder.id === id);
        return found ? t("mail_folder_" + id, found.label) : id;
    }

    // ---------------------------------------------------------------------
    // Rail: folders, unread badge, course/group filters
    // ---------------------------------------------------------------------
    function renderRail() {
        if (!root) return;
        const rail = root.querySelector("#cr-mail-rail");
        if (!rail) return;

        // Course/group chips come from every cached conversation (not just the
        // rows currently rendered), so filtering reaches the whole mailbox.
        const allContexts = Array.from(new Set(state.list.map((conv) => conv.context_name).filter(Boolean))).sort();
        const contextCodes = new Map();
        state.list.forEach((conv) => {
            if (conv.context_name && !contextCodes.has(conv.context_name)) contextCodes.set(conv.context_name, conv.context_code || "");
        });
        const contexts = activeContextsFor(allContexts);
        // While the active-enrollment list is still loading there is no way to tell
        // which chips will survive; painting them all first made half of them
        // vanish a moment later, so the section appears once that is known.
        const contextsPending = state.activeContextsOnly && !state.activeContextCodes && state.activeContextsLoading;

        // The rail is rebuilt on every state change (badge, folders, filters), so
        // skip the DOM swap when nothing it draws actually changed: the boot
        // sequence triggers several of these in a row.
        const signature = railSignature(contexts, contextCodes);
        if (signature === state.railSignature) {
            publishUnreadCount();
            return;
        }
        state.railSignature = signature;

        const folders = FOLDERS.map((folder) => {
            const active = state.folder === folder.id ? " is-active" : "";
            let count = "";
            if (folder.id === "inbox") {
                const n = unreadTotal();
                if (n > 0) count = `<span class="cr-mail-count">${n > 99 ? "99+" : n}</span>`;
            }
            return `
                <button type="button" class="cr-mail-folder${active}" data-action="folder" data-folder="${folder.id}" ${state.folder === folder.id ? 'aria-current="page"' : ""}>
                    <span class="cr-mail-folder-icon">${icon(folder.icon, 17)}</span>
                    <span class="cr-mail-folder-label">${esc(folderLabel(folder.id))}</span>
                    ${count}
                </button>`;
        }).join("");

        const activeToggle = `
            <label class="cr-mail-active-toggle" title="${esc(t("mail_active_only_tooltip", "Only show courses and groups with an active enrollment"))}">
                <input type="checkbox" id="cr-mail-active-only" ${state.activeContextsOnly ? "checked" : ""}>
                <span>${esc(t("mail_active_only", "Active"))}</span>
            </label>`;
        const hiddenByActive = state.activeContextsOnly && state.activeContextCodes && allContexts.length && !contexts.length;
        const contextHtml = allContexts.length && !contextsPending ? `
            <div class="cr-mail-rail-section">
                <div class="cr-mail-rail-title-row">
                    <span class="cr-mail-rail-title">${esc(t("mail_contexts", "Courses & groups"))}</span>
                    ${activeToggle}
                </div>
                ${contexts.map((name) => {
                    const color = courseColorForCode(contextCodes.get(name));
                    return `
                    <button type="button" class="cr-mail-context${state.context === name ? " is-active" : ""}" data-action="context" data-context="${esc(name)}" title="${esc(name)}"${color ? ` style="--cr-mail-context-color:${esc(color)}"` : ""}>
                        <span class="cr-mail-context-dot" aria-hidden="true"></span>
                        <span class="cr-mail-context-label">${esc(name)}</span>
                    </button>`;
                }).join("")}
                ${hiddenByActive ? `<div class="cr-mail-rail-empty">${esc(t("mail_no_active_contexts", "No active courses or groups here"))}</div>` : ""}
            </div>` : "";

        rail.innerHTML = `
            <button type="button" class="cr-mail-compose-btn" data-action="compose">
                <span aria-hidden="true">${icon("compose", 18)}</span>
                <span>${esc(t("mail_compose", "Compose"))}</span>
            </button>
            <nav class="cr-mail-folders">${folders}</nav>
            ${contextHtml}
        `;
        settleContainerAnimation(rail);
        const toggleInput = rail.querySelector("#cr-mail-active-only");
        publishUnreadCount();
        if (toggleInput) {
            toggleInput.addEventListener("change", () => {
                state.activeContextsOnly = toggleInput.checked;
                state.context = "";
                try { chrome.storage.sync.set({ canvas_mail_active_contexts: state.activeContextsOnly }); } catch (_) { /* extension context gone */ }
                if (state.activeContextsOnly) loadActiveContexts();
                renderRail();
                renderList();
            });
        }
    }

    // Everything the rail draws (folder badge, course/group chips and their
    // colours, active filter). A background sync only repaints the rail when this
    // actually changes, instead of on every page it pulls.
    function railSignature(contexts, contextCodes) {
        const colors = contexts.map((name) => courseColorForCode(contextCodes.get(name)) || "").join(",");
        return [
            state.folder,
            unreadTotal(),
            state.context,
            state.activeContextsOnly ? 1 : 0,
            state.activeContextCodes ? state.activeContextCodes.size : -1,
            state.activeContextsLoading ? 1 : 0,
            contexts.join("|"),
            colors,
        ].join("#");
    }

    function activeContextsFor(contexts) {
        if (!state.activeContextsOnly || !state.activeContextCodes) return contexts;
        const codeByName = new Map();
        state.list.forEach((conv) => {
            if (conv.context_name && !codeByName.has(conv.context_name)) codeByName.set(conv.context_name, conv.context_code || "");
        });
        return contexts.filter((name) => {
            const code = codeByName.get(name) || "";
            if (/^(course|group)_/.test(code)) return state.activeContextCodes.has(code);
            // Accounts, direct messages and any other non-course context are
            // never hidden by this switch.
            return true;
        });
    }

    async function loadActiveContexts() {
        if (state.activeContextsLoading || state.activeContextCodes) return;
        state.activeContextsLoading = true;
        try {
            const [courses, groups] = await Promise.all([
                fetchPages(domain() + "/api/v1/courses?enrollment_state=active&per_page=100", 3),
                fetchPages(domain() + "/api/v1/users/self/groups?per_page=100", 2),
            ]);
            const codes = new Set();
            const names = new Set();
            const courseList = [];
            const groupList = [];
            courses.items.forEach((course) => {
                if (!course || !course.id) return;
                const code = "course_" + course.id;
                codes.add(code);
                if (course.name) names.add(course.name);
                courseList.push({ id: code, name: course.name || ("Course " + course.id) });
                if (course.name) state.courseNameById[String(course.id)] = course.name;
            });
            groups.items.forEach((group) => {
                if (!group || !group.id) return;
                const code = "group_" + group.id;
                codes.add(code);
                if (group.name) names.add(group.name);
                groupList.push({ id: code, name: group.name || ("Group " + group.id) });
            });
            courseList.sort((a, b) => a.name.localeCompare(b.name));
            groupList.sort((a, b) => a.name.localeCompare(b.name));
            state.activeContextCodes = codes;
            state.activeContextNames = names;
            state.activeCourseList = courseList;
            state.activeGroupList = groupList;
        } catch (_) {
            // Leave the sets unset: showing every context is safer than hiding
            // courses because one auxiliary request failed.
            state.activeContextCodes = null;
            state.activeContextNames = null;
        } finally {
            state.activeContextsLoading = false;
            renderRail();
            updateComposeContextOptions();
        }
    }

    // ---------------------------------------------------------------------
    // Conversation list
    // ---------------------------------------------------------------------
    function folderUrl(folder, perPage) {
        const params = new URLSearchParams();
        params.set("per_page", String(perPage || LIST_PER_PAGE));
        params.append("include[]", "participant_avatars");
        const scope = FOLDER_SCOPES[folder];
        if (scope) params.set("scope", scope);
        return domain() + "/api/v1/conversations?" + params.toString();
    }

    // Fresh rows win, rows the server did not return stay (a page never covers
    // the whole mailbox), and the result is always newest first.
    function mergeConversations(cached, fresh) {
        const byId = new Map();
        (cached || []).forEach((conv) => {
            if (conv && conv.id !== undefined) byId.set(Number(conv.id), conv);
        });
        (fresh || []).forEach((conv) => {
            if (!conv || conv.id === undefined) return;
            const id = Number(conv.id);
            const previous = byId.get(id);
            const next = previous ? { ...previous, ...conv } : conv;
            // workflow_state on an API row is Canvas' own answer; it is kept aside
            // so a locally remembered read state can expire without losing it.
            if (conv.workflow_state !== undefined) next.serverWorkflowState = conv.workflow_state;
            byId.set(id, next);
        });
        return sortNewestFirst(Array.from(byId.values()));
    }

    function applyLocalOverrides(list) {
        applyWorkflowOverrides(list);
        applyReadOverrides(list);
    }

    // Keywords are matched one by one (all of them must hit) across the people,
    // subject, preview and course of every cached conversation, so a search
    // covers the whole mailbox instead of only the rendered rows.
    // --- Search: message bodies ----------------------------------------------
    // Reading a body costs one request per thread, so the index starts from the detail
    // cache and only tops itself up (bounded, a few at a time) while a search is active.
    const BODY_PREFETCH_CREDITS = 60;
    const BODY_PREFETCH_CONCURRENCY = 3;
    let bodyPrefetchCredits = BODY_PREFETCH_CREDITS;
    let bodyPrefetchRunning = false;

    function indexCachedBodies() {
        try {
            chrome.storage.local.get(null, (all) => {
                if (chrome.runtime.lastError || !all) return;
                // Keys are per account, so match the prefix and parse the id off the end.
                const prefix = CACHE_PREFIX + encodeURIComponent(location.origin) + "_";
                let gained = false;
                Object.keys(all).forEach((key) => {
                    if (key.indexOf(prefix) !== 0) return;
                    const marker = key.lastIndexOf("_detail_");
                    if (marker === -1) return;
                    const id = key.slice(marker + "_detail_".length);
                    if (!/^\d+$/.test(id)) return;   // detail_index and friends
                    const entry = all[key];
                    const text = detailSearchText(entry && entry.data);
                    if (!text) return;
                    bodyTextCache.set(Number(id), text);
                    gained = true;
                });
                if (gained) invalidateHaystacks();
            });
        } catch (_) { /* extension context gone */ }
    }

    async function fetchBodyText(id) {
        try {
            // Never mark a thread read just because it was searched.
            const params = new URLSearchParams({ auto_mark_as_read: "false" });
            const detail = await getJson(domain() + "/api/v1/conversations/" + id + "?" + params.toString());
            return detailSearchText(detail);
        } catch (_) {
            return "";
        }
    }

    // --- Search highlighting ---------------------------------------------------
    // Opening a thread from a search marks the words that matched, in the theme's link
    // colour, so a hit buried in a long message can be found without re-reading it.
    function clearSearchHighlights(scope) {
        if (!scope) return;
        scope.querySelectorAll("mark.cr-mail-hit").forEach((mark) => {
            const parent = mark.parentNode;
            if (!parent) return;
            while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
            parent.removeChild(mark);
        });
    }

    function highlightSearchHits(scope) {
        if (!scope) return;
        clearSearchHighlights(scope);
        // Matches the list filter exactly: same tokens, same lower-casing, so the reader
        // lights up precisely the words that put this thread in the results.
        const needles = searchTokens().filter((token) => token.length > 1).sort((a, b) => b.length - a.length);
        if (!needles.length) return;
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
                const parent = node.parentElement;
                if (!parent) return NodeFilter.FILTER_REJECT;
                if (parent.closest("mark.cr-mail-hit, script, style")) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            },
        });
        const targets = [];
        while (walker.nextNode()) targets.push(walker.currentNode);
        targets.forEach((node) => {
            const text = node.nodeValue;
            const lower = text.toLowerCase();
            const ranges = [];
            needles.forEach((needle) => {
                let at = lower.indexOf(needle);
                while (at !== -1) {
                    ranges.push([at, at + needle.length]);
                    at = lower.indexOf(needle, at + needle.length);
                }
            });
            if (!ranges.length) return;
            ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
            const merged = [];
            ranges.forEach((range) => {
                const last = merged[merged.length - 1];
                if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
                else merged.push([range[0], range[1]]);
            });
            const fragment = document.createDocumentFragment();
            let cursor = 0;
            merged.forEach(([start, end]) => {
                if (start > cursor) fragment.appendChild(document.createTextNode(text.slice(cursor, start)));
                const mark = document.createElement("mark");
                mark.className = "cr-mail-hit";
                mark.textContent = text.slice(start, end);
                fragment.appendChild(mark);
                cursor = end;
            });
            if (cursor < text.length) fragment.appendChild(document.createTextNode(text.slice(cursor)));
            if (node.parentNode) node.parentNode.replaceChild(fragment, node);
        });
    }

    async function prefetchBodiesForSearch() {
        if (bodyPrefetchRunning || !mounted || !root) return;
        if (!searchTokens().length || bodyPrefetchCredits <= 0) return;
        const missing = state.list.filter((conv) => conv && !bodyTextCache.has(Number(conv.id)));
        if (!missing.length) return;
        bodyPrefetchRunning = true;
        try {
            for (let i = 0; i < missing.length && bodyPrefetchCredits > 0; i += BODY_PREFETCH_CONCURRENCY) {
                const batch = missing.slice(i, i + BODY_PREFETCH_CONCURRENCY);
                bodyPrefetchCredits -= batch.length;
                const texts = await Promise.all(batch.map((conv) => fetchBodyText(conv.id)));
                let gained = false;
                texts.forEach((text, index) => {
                    if (!text) return;
                    bodyTextCache.set(Number(batch[index].id), text);
                    gained = true;
                });
                // Still searching? Then the new bodies may match: repaint.
                if (gained) {
                    invalidateHaystacks();
                    if (mounted && searchTokens().length) renderList();
                }
            }
        } catch (_) {
            /* offline or rate limited: cached bodies still search */
        } finally {
            bodyPrefetchRunning = false;
        }
    }

    function searchTokens() {
        return String(state.search || "")
            .toLowerCase()
            .split(/\s+/)
            .map((token) => token.replace(/^["'“”‘’(\[]+|["'“”‘’.,;:!?)\]]+$/g, ""))
            .filter(Boolean);
    }

    function htmlToSearchText(html) {
        if (!html) return "";
        try {
            const doc = new DOMParser().parseFromString(String(html), "text/html");
            return doc.body ? doc.body.textContent : "";
        } catch (_) {
            return String(html).replace(/<[^>]*>/g, " ");
        }
    }

    function detailSearchText(detail) {
        if (!detail) return "";
        const messages = Array.isArray(detail.messages) ? detail.messages : [];
        const parts = [];
        messages.forEach((message) => {
            if (message && message.body) parts.push(htmlToSearchText(message.body));
        });
        return parts.join(" \n ").toLowerCase();
    }

    // Bodies change while the inbox is open (a thread gets read, a search fills them in),
    // so the per-conversation haystack has to be dropped when that happens.
    function invalidateHaystacks() {
        state.list.forEach((conv) => { if (conv) haystackCache.delete(conv); });
    }

    function conversationHaystack(conv) {
        let text = haystackCache.get(conv);
        if (text !== undefined) return text;
        text = [
            conv.subject,
            conv.last_message,
            conv.context_name,
            ...participantsOf(conv).map(personName),
            bodyTextCache.get(Number(conv.id)) || "",
        ].filter(Boolean).join(" \n ").toLowerCase();
        haystackCache.set(conv, text);
        return text;
    }

    function sectionOf(conv) {
        if (isUnread(conv)) return "unread";
        const time = convTimestamp(conv);
        return time && Date.now() - time <= WEEK_MS ? "week" : "earlier";
    }

    // Search results are a flat newest-first list; everywhere else the inbox is
    // split into unread / this week / earlier, each newest first.
    // Rendering happens far more often than the list changes, so the date ordering
    // is computed once per change instead of on every paint.
    function bumpListVersion() {
        state.listVersion++;
    }

    function sortedList() {
        if (!state.sortedList || state.sortedVersion !== state.listVersion) {
            state.sortedList = sortNewestFirst(state.list);
            state.sortedVersion = state.listVersion;
        }
        return state.sortedList;
    }

    function listEntries() {
        const tokens = searchTokens();
        const filtered = sortedList().filter((conv) => {
            if (!conv) return false;
            if (state.context && conv.context_name !== state.context) return false;
            if (!tokens.length) return true;
            const haystack = conversationHaystack(conv);
            return tokens.every((token) => haystack.includes(token));
        });
        if (tokens.length) return filtered.map((conv) => ({ conv, section: "" }));
        const buckets = new Map(SECTIONS.map((section) => [section.id, []]));
        filtered.forEach((conv) => buckets.get(sectionOf(conv)).push(conv));
        const out = [];
        SECTIONS.forEach((section) => {
            buckets.get(section.id).forEach((conv) => out.push({ conv, section: section.id }));
        });
        return out;
    }

    function visibleConversations() {
        return listEntries().map((entry) => entry.conv);
    }

    function sectionHeadHtml(id, count) {
        const section = SECTIONS.find((item) => item.id === id);
        if (!section) return "";
        return `
            <div class="cr-mail-section cr-mail-section-${esc(id)}" role="presentation">
                <span class="cr-mail-section-label">${esc(t(section.key, section.label))}</span>
                <span class="cr-mail-section-count">${count}</span>
            </div>`;
    }

    function listRow(conv) {
        const unread = isUnread(conv);
        const active = state.openId === conv.id;
        const name = conversationName(conv);
        const subject = conv.subject || t("mail_no_subject", "(no subject)");
        const preview = conv.last_message || "";
        const time = listTime(conv.last_message_at || conv.last_authored_message_at || conv.start_at);
        const starred = !!conv.starred;
        const attachments = hasAttachments(conv) ? `<span class="cr-mail-row-attach" title="${esc(t("mail_has_attachments", "Has attachments"))}">${icon("paperclip", 13)}</span>` : "";
        const count = Number(conv.message_count) > 1 ? `<span class="cr-mail-row-count">${Number(conv.message_count)}</span>` : "";
        return `
            <div class="cr-mail-row${unread ? " is-unread" : ""}${active ? " is-active" : ""}" data-action="open" data-id="${esc(conv.id)}" role="button" tabindex="0" aria-label="${esc(name + " — " + subject)}">
                ${avatarHtml(name, conversationAvatar(conv))}
                <div class="cr-mail-row-main">
                    <div class="cr-mail-row-top">
                        <span class="cr-mail-row-name">${unread ? '<span class="cr-mail-unread-dot" aria-hidden="true"></span>' : ""}<span class="cr-mail-row-name-text">${esc(name)}</span></span>
                        <span class="cr-mail-row-time">${esc(time)}</span>
                    </div>
                    <div class="cr-mail-row-subject">${esc(subject)}</div>
                    <div class="cr-mail-row-preview">${attachments}${count}<span>${esc(preview)}</span></div>
                </div>
                <button type="button" class="cr-mail-star${starred ? " is-on" : ""}" data-action="star" data-id="${esc(conv.id)}" title="${esc(t("mail_star", "Star"))}" aria-label="${esc(t("mail_star", "Star"))}" aria-pressed="${starred ? "true" : "false"}">${icon(starred ? "star-filled" : "star", 16)}</button>
            </div>`;
    }

    // Boot paints the list a few times in a row (skeleton, cache, newest page), and
    // most of those produce the very same markup. Writing identical HTML anyway
    // tears the rows down and rebuilds them, which is what made the first second
    // flicker, so the DOM is only touched when the markup really changed.
    function paintListDom(listEl, titleEl, titleHtml, listHtml, rows) {
        if (titleHtml !== state.listTitleHtml) {
            titleEl.innerHTML = titleHtml;
            state.listTitleHtml = titleHtml;
        }
        if (listHtml === state.listHtml) return;
        const scrollTop = listEl.scrollTop;
        listEl.innerHTML = listHtml;
        state.listHtml = listHtml;
        if (rows) settleContainerAnimation(listEl);
        if (scrollTop && listEl.scrollTop !== scrollTop) listEl.scrollTop = scrollTop;
    }

    function renderList() {
        if (!root) return;
        const listEl = root.querySelector("#cr-mail-list");
        const titleEl = root.querySelector("#cr-mail-list-title");
        if (!listEl || !titleEl) return;
        const entries = listEntries();
        const visible = entries.map((entry) => entry.conv);
        const folderName = folderLabel(state.folder);
        const scopeNote = state.context
            ? `<button type="button" class="cr-mail-title-chip" data-action="context" data-context="${esc(state.context)}" title="${esc(t("mail_clear_filter", "Clear filter"))}">${esc(state.context)} <span aria-hidden="true">${icon("close", 11)}</span></button>`
            : "";

        const titleHtml = `
            <span class="cr-mail-title-text">${esc(folderName)}</span>
            <span class="cr-mail-title-count">${state.listLoaded ? visible.length + (state.listComplete ? "" : "+") : ""}</span>
            ${scopeNote}
            <span class="cr-mail-list-title-actions">
                <span class="cr-mail-refresh-age" id="cr-mail-refresh-age" aria-live="polite"></span>
                <button type="button" class="cr-mail-icon-btn cr-mail-title-refresh" data-action="refresh" title="${esc(t("mail_refresh", "Refresh"))}" aria-label="${esc(t("mail_refresh", "Refresh"))}">${icon("refresh", 16)}</button>
            </span>
            ${state.listLoading ? '<span class="cr-mail-spinner" aria-label="' + esc(t("mail_loading", "Loading")) + '"></span>' : ""}
        `;

        if (state.listError && !state.list.length) {
            paintListDom(listEl, titleEl, titleHtml, `
                <div class="cr-mail-empty">
                    <div class="cr-mail-empty-title">${esc(t("mail_load_failed", "Couldn't load your mail"))}</div>
                    <p>${esc(state.listError)}</p>
                    <button type="button" class="cr-mail-btn" data-action="refresh">${esc(t("mail_retry", "Try again"))}</button>
                </div>`);
            updateRefreshAge();
            return;
        }

        if (!state.listLoaded && state.listLoading) {
            // The cache usually lands within a frame or two; showing the skeleton
            // first only made the list flash on every load.
            if (Date.now() < state.skeletonGraceUntil) return;
            paintListDom(listEl, titleEl, titleHtml, Array.from({ length: 6 }).map(() => `
                <div class="cr-mail-row cr-mail-row-skeleton" aria-hidden="true">
                    <span class="cr-mail-sk cr-mail-sk-avatar"></span>
                    <div class="cr-mail-row-main">
                        <span class="cr-mail-sk cr-mail-sk-line" style="width:55%"></span>
                        <span class="cr-mail-sk cr-mail-sk-line" style="width:82%"></span>
                        <span class="cr-mail-sk cr-mail-sk-line" style="width:68%"></span>
                    </div>
                </div>`).join(""));
            updateRefreshAge();
            return;
        }

        if (!visible.length) {
            const searching = state.search.trim();
            paintListDom(listEl, titleEl, titleHtml, `
                <div class="cr-mail-empty">
                    <div class="cr-mail-empty-icon" aria-hidden="true">${icon(searching ? "search" : "inbox", 26)}</div>
                    <div class="cr-mail-empty-title">${esc(searching ? t("mail_no_results", "No mail matches your search") : t("mail_empty_folder", "Nothing here"))}</div>
                    <p>${esc(searching ? t("mail_no_results_hint", "Try a different word, or clear the search box.") : t("mail_empty_folder_hint", "New messages will show up here."))}</p>
                </div>`);
            updateRefreshAge();
            return;
        }

        // Search and filter results stream in exactly like the normal list:
        // the first rows render immediately and more are appended as the pane is
        // scrolled, instead of dumping every match into the DOM at once.
        const renderLimit = Math.min(visible.length, state.listRenderLimit);
        const sectionCounts = new Map();
        entries.forEach((entry) => {
            if (!entry.section) return;
            sectionCounts.set(entry.section, (sectionCounts.get(entry.section) || 0) + 1);
        });
        let html = "";
        let lastSection = null;
        let rendered = 0;
        for (const entry of entries) {
            if (rendered >= renderLimit) break;
            if (entry.section && entry.section !== lastSection) {
                lastSection = entry.section;
                html += sectionHeadHtml(entry.section, sectionCounts.get(entry.section) || 0);
            }
            html += listRow(entry.conv);
            rendered++;
        }
        if (state.listLoadingMore || (state.listSyncing && rendered >= renderLimit && rendered < visible.length)) {
            html += `<div class="cr-mail-list-more"><span class="cr-mail-spinner"></span>${esc(t("mail_loading_more", "Loading more…"))}</div>`;
        }
        paintListDom(listEl, titleEl, titleHtml, html, true);
        updateRefreshAge();
        if (state.listRenderLimit < visible.length) {
            requestAnimationFrame(() => {
                if (!root || !listEl.isConnected) return;
                // Before the overlay has been measured the pane reports a height of
                // zero; treating that as "nothing fills the pane" would render the
                // whole cached mailbox on the first frame.
                const paneHeight = listEl.clientHeight;
                if (!paneHeight) return;
                if (listEl.scrollHeight > paneHeight + 8) return;
                // Grow only as far as the pane can show, never the whole list.
                const next = Math.min(visible.length, state.listRenderLimit + LIST_RENDER_STEP * 3);
                if (next <= state.listRenderLimit) return;
                state.listRenderLimit = next;
                renderList();
            });
        }
    }

    async function loadMoreList() {
        if (!mounted || state.listLoading || state.listLoadingMore) return;
        const visible = visibleConversations();
        if (state.listRenderLimit < visible.length) {
            state.listRenderLimit = Math.min(visible.length, state.listRenderLimit + LIST_RENDER_STEP);
            renderList();
            return;
        }
        // The background sync walks the remaining pages on its own; two pagers at
        // once would show the same conversation twice.
        if (state.listSyncing || state.listComplete) return;
        if (!state.listNextUrl) return;
        const gen = state.listGen;
        state.listLoadingMore = true;
        renderList();
        try {
            const page = await fetchConversationPage(state.listNextUrl);
            if (gen !== state.listGen) return;
            state.list = mergeConversations(state.list, page.items);
            applyLocalOverrides(state.list);
            bumpListVersion();
            state.listNextUrl = page.next || null;
            state.listHasMore = !!page.next;
            if (!page.next) state.listComplete = true;
            // Keep at most ten loaded-but-hidden rows after a new page arrives.
            state.listRenderLimit = Math.max(state.listRenderLimit, state.list.length - 10);
            refreshUnreadIndex();
            writeMailCache("list_" + state.folder, state.list, {
                hasMore: state.listHasMore,
                next: state.listNextUrl,
                complete: state.listComplete,
            });
        } catch (error) {
            showToast((error && error.message) || t("mail_load_failed", "Couldn't load your mail"), "error");
        } finally {
            if (gen === state.listGen) {
                state.listLoadingMore = false;
                renderRail();
                renderList();
            }
        }
    }

    function mailCacheKey(kind) {
        return CACHE_PREFIX + encodeURIComponent(location.origin) + "_" + (state.userId || "anon") + "_" + kind;
    }

    function readMailCache(kind) {
        return new Promise((resolve) => {
            try {
                chrome.storage.local.get(mailCacheKey(kind), (stored) => {
                    if (chrome.runtime.lastError) { resolve(null); return; }
                    const entry = stored && stored[mailCacheKey(kind)];
                    if (!entry || !entry.at || Date.now() - entry.at > CACHE_TTL_MS) { resolve(null); return; }
                    resolve(entry);
                });
            } catch (_) { resolve(null); }
        });
    }

    function writeMailCache(kind, data, extra) {
        try {
            chrome.storage.local.set({ [mailCacheKey(kind)]: { at: Date.now(), data, ...(extra || {}) } });
        } catch (_) { /* extension context gone */ }
        if (kind.indexOf("detail_") === 0) {
            touchDetailCache(kind.slice("detail_".length));
            // A thread just loaded: index its body so the next search can see it.
            if (kind !== "detail_index") {
                const id = Number(kind.slice("detail_".length));
                const text = detailSearchText(data);
                if (Number.isFinite(id) && text) {
                    bodyTextCache.set(id, text);
                    invalidateHaystacks();
                }
            }
        }
    }

    // Full conversation bodies are cached one key per conversation, which grows
    // with every mail ever opened. A small index keeps only the newest few so the
    // store (and the reads that go with it) stay bounded.
    const DETAIL_CACHE_LIMIT = 24;

    function touchDetailCache(id) {
        try {
            const indexKey = mailCacheKey("detail_index");
            chrome.storage.local.get(indexKey, (stored) => {
                const index = (stored && stored[indexKey] && stored[indexKey].ids) || [];
                const next = index.filter((entry) => String(entry) !== String(id));
                next.push(String(id));
                const evicted = next.length > DETAIL_CACHE_LIMIT ? next.splice(0, next.length - DETAIL_CACHE_LIMIT) : [];
                chrome.storage.local.set({ [indexKey]: { at: Date.now(), ids: next } });
                const keys = evicted.map((oldId) => mailCacheKey("detail_" + oldId));
                if (keys.length) chrome.storage.local.remove(keys);
            });
        } catch (_) { /* extension context gone */ }
    }

    function removeMailCache(kind) {
        try { chrome.storage.local.remove(mailCacheKey(kind)); } catch (_) { /* extension context gone */ }
    }

    async function clearMailCache() {
        try {
            const stored = await chrome.storage.local.get(null);
            const keys = Object.keys(stored || {}).filter((key) => key.startsWith(CACHE_PREFIX));
            if (keys.length) await chrome.storage.local.remove(keys);
        } catch (_) { /* extension context gone */ }
        state.lastRefreshAt = 0;
        updateRefreshAge();
        showToast(t("mail_cache_cleared", "Canvas Mail Refined cache cleared"));
    }

    // The list pane keeps its progressive rendering (only the first rows are in
    // the DOM), but the whole folder is cached: the first visit pulls every page
    // into storage, later visits paint from that cache and just merge a fresh
    // first page on top. Search, course filters and the unread badge therefore
    // see every conversation instead of only the rendered ones.
    async function loadFolder(folder, options) {
        const silent = !!(options && options.silent);
        const keepFilters = !!(options && options.keepFilters);
        state.folder = folder;
        if (!keepFilters) {
            state.context = "";
            state.search = "";
            const searchEl = root && root.querySelector("#cr-mail-search");
            if (searchEl) searchEl.value = "";
        }
        state.listError = "";
        state.listLoading = true;
        // Fake mail: never touch the network or the cache - what is on screen must not be real.
        // Only the inbox gets generated conversations; Sent/Archived/Starred read as empty so a
        // real message can never surface through another folder.
        if (fakeMailOn()) {
            state.list = folder === "inbox" ? buildFakeList() : [];
            bumpListVersion();
            state.listComplete = true;
            state.listNextUrl = null;
            state.listHasMore = false;
            state.listRenderLimit = LIST_INITIAL_RENDER;
            state.listLoaded = true;
            state.listLoading = false;
            state.listLoadingMore = false;
            state.listFetchedAt = Date.now();
            state.lastRefreshAt = Date.now();
            refreshUnreadIndex();
            renderRail();
            renderList();
            updateRefreshAge();
            return;
        }
        // The unread index belongs to the inbox; other folders reuse the last one
        // so the badge does not fall back to Canvas' (possibly stale) counter.
        if (folder === "inbox") state.unreadIds = null;
        const gen = ++state.listGen;
        // Any sync started for the previous folder/refresh is invalidated here; it
        // bails out at its next checkpoint instead of clearing the flag below.
        state.listSyncGen++;
        state.listSyncing = false;
        if (!silent) {
            const cached = await readMailCache("list_" + folder);
            if (gen !== state.listGen) return;
            if (cached && Array.isArray(cached.data)) {
                // Older cache entries predate the slimming, so normalise on read.
                state.list = sortNewestFirst(cached.data.map(slimConversation));
                applyLocalOverrides(state.list);
                bumpListVersion();
                state.listComplete = !!cached.complete;
                state.listFetchedAt = cached.at || 0;
                state.listNextUrl = cached.next || null;
                state.listHasMore = !state.listComplete && !!state.listNextUrl;
                state.listRenderLimit = LIST_INITIAL_RENDER;
                state.listLoaded = true;
                state.lastRefreshAt = cached.at;
                refreshUnreadIndex();
            } else {
                state.list = [];
                bumpListVersion();
                state.listHasMore = false;
                state.listNextUrl = null;
                state.listComplete = false;
                state.listRenderLimit = LIST_INITIAL_RENDER;
                state.listLoaded = false;
            }
            state.listLoadingMore = false;
        }
        renderRail();
        renderList();
        updateRefreshAge();
        try {
            const page = await fetchConversationPage(folderUrl(folder, LIST_PER_PAGE));
            if (gen !== state.listGen) return;
            state.list = mergeConversations(state.list, page.items);
            applyLocalOverrides(state.list);
            bumpListVersion();
            state.listNextUrl = page.next || null;
            state.listHasMore = !!page.next;
            if (!page.next) state.listComplete = true;
            state.listRenderLimit = Math.max(state.listRenderLimit, LIST_INITIAL_RENDER);
            state.listLoaded = true;
            state.lastRefreshAt = Date.now();
            state.listFetchedAt = Date.now();
            refreshUnreadIndex();
            updateRefreshAge();
            writeMailCache("list_" + folder, state.list, {
                hasMore: state.listHasMore,
                next: state.listNextUrl,
                complete: state.listComplete,
            });
            // Keep an open conversation in sync with the fresh row (star/unread state).
            if (state.openId) {
                const row = state.list.find((conv) => Number(conv.id) === Number(state.openId));
                if (row && state.detail && Number(state.detail.id) === Number(row.id)) {
                    state.detail = { ...row, messages: state.detail.messages, participants: state.detail.participants || row.participants };
                }
            }
        } catch (error) {
            if (gen !== state.listGen) return;
            state.listError = (error && error.message) || String(error);
        } finally {
            if (gen === state.listGen) {
                state.listLoading = false;
                renderRail();
                renderList();
            }
        }
        if (gen !== state.listGen) return;
        const stale = Date.now() - (state.listFetchedAt || 0) > FULL_RESYNC_MS;
        if (!state.listComplete || stale) syncFolderInBackground(folder, gen);
    }

    // Walks the remaining pages once and caches them. Pages are merged in as they
    // arrive, and the final page prunes conversations the server no longer
    // returns (archived or deleted elsewhere).
    async function syncFolderInBackground(folder, gen) {
        if (state.listSyncing) return;
        const mySync = ++state.listSyncGen;
        state.listSyncing = true;
        state.listSyncFolder = folder;
        const seen = new Map();
        let next = folderUrl(folder, FULL_SYNC_PER_PAGE);
        let pages = 0;
        let complete = false;
        const commit = () => {
            const server = Array.from(seen.values());
            const leftover = state.list.filter((conv) => conv && conv.id !== undefined && !seen.has(Number(conv.id)));
            state.list = mergeConversations(complete ? server : server.concat(leftover), []);
            applyLocalOverrides(state.list);
            bumpListVersion();
            refreshUnreadIndex();
            // Older pages land below the rows that are already rendered, so the
            // list waits for the single repaint at the end of the sync. The rail
            // only repaints when new courses/groups show up (it self-guards).
            renderRail();
        };
        try {
            while (next && pages < FULL_SYNC_MAX_PAGES) {
                const page = await fetchConversationPage(next);
                if (state.listSyncGen !== mySync || gen !== state.listGen || state.folder !== folder || !mounted) return;
                pages++;
                page.items.forEach((conv) => {
                    if (conv && conv.id !== undefined) seen.set(Number(conv.id), conv);
                });
                next = page.next || null;
                complete = !next;
                state.listComplete = complete;
                state.listNextUrl = next;
                state.listHasMore = !!next;
                state.listFetchedAt = Date.now();
                commit();
                // Rewriting the whole cache after every page means serialising the
                // growing mailbox over and over; the last page is what matters and an
                // interrupted sync just resumes from the stored pointer.
                if (!next || pages % 4 === 1) {
                    writeMailCache("list_" + folder, state.list, { next, hasMore: !!next, complete });
                }
            }
            // Past the page cap the cache stays marked incomplete so the next
            // visit continues instead of pretending everything is cached.
            state.listComplete = complete;
        } catch (_) {
            /* keep whatever was merged; the next refresh retries */
        } finally {
            if (state.listSyncGen === mySync) {
                state.listSyncing = false;
                state.listSyncFolder = "";
                if (gen === state.listGen && mounted) {
                    renderRail();
                    renderList();
                }
            }
        }
    }

    // The badge number comes from the fully cached inbox when it is available so
    // locally remembered read state is always taken into account; the server
    // counter is only the fallback while the cache is still partial.
    function refreshUnreadIndex() {
        if (state.folder !== "inbox" || !state.listLoaded || !state.listComplete) return;
        const ids = new Set();
        state.list.forEach((conv) => {
            if (!conv || isArchived(conv)) return;
            if (isUnread(conv)) ids.add(Number(conv.id));
        });
        state.unreadIds = ids;
    }

    function unreadTotal() {
        if (state.unreadIds) return state.unreadIds.size;
        const count = Number(state.unreadCount);
        return Number.isFinite(count) && count > 0 ? count : 0;
    }

    // content.js paints the Better Sidebar badge from the native Canvas counter;
    // this publishes the locally corrected number so both agree. Nothing is
    // published before the first count is known, so the native badge is kept
    // until there is something better to show.
    function publishUnreadCount() {
        const known = state.unreadIds !== null || (state.unreadCount !== null && Number.isFinite(Number(state.unreadCount)));
        if (!known) return;
        const count = Math.max(0, unreadTotal());
        try {
            if (document.documentElement.dataset.crMailUnread !== String(count)) {
                document.documentElement.dataset.crMailUnread = String(count);
                document.dispatchEvent(new CustomEvent("cr-mail-unread-count", { detail: { count } }));
            }
        } catch (_) { /* no DOM / no CustomEvent */ }
    }

    async function loadUnreadCount() {
        if (fakeMailOn()) {
            // Keep the badge consistent with the fake inbox instead of showing the real count.
            state.unreadCount = buildFakeList().filter((conv) => conv.workflow_state === "unread").length;
            renderRail();
            return;
        }
        try {
            const data = await getJson(domain() + "/api/v1/conversations/unread_count");
            const count = data && (data.unread_count !== undefined ? data.unread_count : data);
            const parsed = Number(count);
            if (Number.isFinite(parsed)) {
                state.unreadCount = parsed;
                renderRail();
            }
        } catch (_) { /* the badge is optional */ }
    }

    function refreshCurrentFolder() {
        loadUnreadCount();
        loadFolder(state.folder, { silent: state.list.length > 0, keepFilters: true });
        flushReadPushes();
        if (state.openId) loadConversation(state.openId, { silent: true });
    }

    // ---------------------------------------------------------------------
    // Reading pane
    // ---------------------------------------------------------------------
    function renderReader() {
        if (!root) return;
        root.classList.toggle("cr-mail-mobile-reader", state.mobileReader && !!state.openId);
        const reader = root.querySelector("#cr-mail-reader");
        if (!reader) return;

        if (!state.openId) {
            state.readerConvId = null;
            reader.innerHTML = `
                <div class="cr-mail-reader-empty">
                    <div class="cr-mail-reader-empty-icon" aria-hidden="true">${icon("mail-open", 40)}</div>
                    <div class="cr-mail-empty-title">${esc(t("mail_pick_conversation", "Select a conversation"))}</div>
                    <p>${esc(t("mail_pick_hint", "Pick a message on the left, or compose a new one."))}</p>
                    <button type="button" class="cr-mail-btn" data-action="compose">${esc(t("mail_compose", "Compose"))}</button>
                </div>`;
            return;
        }

        if (state.detailLoading && !state.detail) {
            reader.innerHTML = `
                <div class="cr-mail-reader-head">
                    <div class="cr-mail-reader-topline">
                        <button type="button" class="cr-mail-icon-btn cr-mail-back-list" data-action="back-to-list" title="${esc(t("mail_back", "Back"))}">${icon("back", 17)}</button>
                        <span class="cr-mail-spinner"></span>
                    </div>
                    <span class="cr-mail-sk cr-mail-sk-line" style="width:62%;height:22px"></span>
                </div>
                <div class="cr-mail-thread">
                    ${Array.from({ length: 2 }).map(() => `<div class="cr-mail-msg"><span class="cr-mail-sk cr-mail-sk-avatar"></span><div class="cr-mail-msg-content"><span class="cr-mail-sk cr-mail-sk-line" style="width:38%"></span><span class="cr-mail-sk cr-mail-sk-line" style="width:90%"></span><span class="cr-mail-sk cr-mail-sk-line" style="width:74%"></span></div></div>`).join("")}
                </div>`;
            return;
        }

        if (state.detailError && !state.detail) {
            reader.innerHTML = `
                <div class="cr-mail-reader-head">
                    <div class="cr-mail-reader-topline">
                        <button type="button" class="cr-mail-icon-btn cr-mail-back-list" data-action="back-to-list" title="${esc(t("mail_back", "Back"))}">${icon("back", 17)}</button>
                    </div>
                </div>
                <div class="cr-mail-empty">
                    <div class="cr-mail-empty-title">${esc(t("mail_open_failed", "Couldn't open this conversation"))}</div>
                    <p>${esc(state.detailError)}</p>
                    <button type="button" class="cr-mail-btn" data-action="retry-detail">${esc(t("mail_retry", "Try again"))}</button>
                </div>`;
            return;
        }

        const conv = state.detail;
        if (!conv) return;
        const previousReply = reader.querySelector("#cr-mail-reply-text");
        const replyHadFocus = !!previousReply && document.activeElement === previousReply;
        const replySelection = previousReply
            ? [previousReply.selectionStart, previousReply.selectionEnd]
            : null;
        const previousThread = reader.querySelector("#cr-mail-thread");
        const sameConversation = state.readerConvId === conv.id;
        const previousScroll = sameConversation && previousThread ? previousThread.scrollTop : null;
        const wasAtBottom = !previousThread || (previousThread.scrollHeight - previousThread.scrollTop - previousThread.clientHeight) < 48;
        const unread = isUnread(conv);
        const archived = isArchived(conv);
        const starred = !!conv.starred;
        const people = peopleSummary(conv);
        const messages = Array.isArray(conv.messages) ? conv.messages.slice().reverse() : [];
        const confirm = state.confirmDelete === conv.id;
        const participantList = participantsOf(conv);
        const shownParticipants = participantList.slice(0, 4);
        const hiddenParticipants = participantList.length - shownParticipants.length;
        const participantsBar = shownParticipants.map((person) => avatarHtml(personName(person), person.avatar_url, "is-small")).join("")
            + (hiddenParticipants > 0 ? `<span class="cr-mail-avatar is-small is-more" aria-hidden="true">+${hiddenParticipants}</span>` : "");

        reader.innerHTML = `
            <div class="cr-mail-reader-head">
                <div class="cr-mail-reader-subject-row">
                    <button type="button" class="cr-mail-icon-btn cr-mail-back-list" data-action="back-to-list" title="${esc(t("mail_back", "Back"))}">${icon("back", 17)}</button>
                    <h2 class="cr-mail-reader-subject">${esc(conv.subject || t("mail_no_subject", "(no subject)"))}</h2>
                    <div class="cr-mail-reader-actions">
                        <button type="button" class="cr-mail-icon-btn${starred ? " is-on" : ""}" data-action="star" data-id="${esc(conv.id)}" title="${esc(t("mail_star", "Star"))}" aria-pressed="${starred ? "true" : "false"}">${icon(starred ? "star-filled" : "star", 17)}</button>
                        <button type="button" class="cr-mail-icon-btn" data-action="forward" data-id="${esc(conv.id)}" title="${esc(t("mail_forward", "Forward"))}" aria-label="${esc(t("mail_forward", "Forward"))}">${icon("forward", 17)}</button>
                        <button type="button" class="cr-mail-icon-btn" data-action="toggle-read" data-id="${esc(conv.id)}" title="${esc(unread ? t("mail_mark_read", "Mark as read") : t("mail_mark_unread", "Mark as unread"))}">${icon(unread ? "mail-open" : "mail", 17)}</button>
                        <button type="button" class="cr-mail-icon-btn" data-action="archive" data-id="${esc(conv.id)}" title="${esc(archived ? t("mail_unarchive", "Move to inbox") : t("mail_archive", "Archive"))}">${icon("archive", 17)}</button>
                        ${confirm
                            ? `<span class="cr-mail-confirm">
                                   <span>${esc(t("mail_delete_confirm", "Delete?"))}</span>
                                   <button type="button" class="cr-mail-confirm-yes" data-action="delete-confirm" data-id="${esc(conv.id)}">${esc(t("mail_delete_yes", "Delete"))}</button>
                                   <button type="button" class="cr-mail-confirm-no" data-action="delete-cancel">${esc(t("mail_cancel", "Cancel"))}</button>
                               </span>`
                            : `<button type="button" class="cr-mail-icon-btn cr-mail-danger" data-action="delete" data-id="${esc(conv.id)}" title="${esc(t("mail_delete", "Delete"))}">${icon("trash", 17)}</button>`}
                    </div>
                </div>
                <div class="cr-mail-reader-people">
                    ${conv.context_name ? (() => {
                        const chipColor = courseColorForCode(conv.context_code);
                        return `<span class="cr-mail-chip${chipColor ? " has-course-color" : ""}"${chipColor ? ` style="--cr-mail-context-color:${esc(chipColor)}"` : ""}>${chipColor ? '<span class="cr-mail-chip-dot" aria-hidden="true"></span>' : ""}${esc(conv.context_name)}</span>`;
                    })() : ""}
                    ${conv.private === false ? `<span class="cr-mail-chip is-quiet">${esc(t("mail_group", "Group"))}</span>` : ""}
                    <span class="cr-mail-avatar-stack">${participantsBar}</span>
                    <span class="cr-mail-reader-names">${esc(people)}</span>
                    <span class="cr-mail-reader-total">${messages.length > 1 ? esc(t("mail_messages_count", "{{N}} messages").replace("{{N}}", String(messages.length))) : ""}</span>
                </div>
            </div>
            <div class="cr-mail-thread" id="cr-mail-thread">
                ${messages.map((msg) => messageHtml(msg, conv)).join("")}
            </div>
            <form class="cr-mail-reply" id="cr-mail-reply-form">
                <div class="cr-mail-reply-head">
                    ${icon("reply", 15)}
                    <span>${esc(t("mail_replying_to", "Reply to {{NAMES}}").replace("{{NAMES}}", state.replyRecipients.map((recipient) => recipient.name).join(", ") || people))}</span>
                </div>
                <textarea id="cr-mail-reply-text" placeholder="${esc(t("mail_reply_placeholder", "Write a reply…"))}" rows="3">${esc(state.lastReply)}</textarea>
                <div class="cr-mail-reply-actions">
                    <span class="cr-mail-kbd-hint">${esc(t("mail_send_hint", "Ctrl/Cmd + Enter to send"))}</span>
                    <button type="submit" class="cr-mail-btn cr-mail-btn-primary" ${state.replySending ? "disabled" : ""}>${icon("send", 15)}<span>${state.replySending ? esc(t("mail_sending", "Sending…")) : esc(t("mail_send", "Send"))}</span></button>
                </div>
            </form>
        `;
        const thread = reader.querySelector("#cr-mail-thread");
        if (thread) {
            settleContainerAnimation(thread);
            highlightSearchHits(thread);
            // New conversation (or a reply that landed at the bottom) opens on the
            // newest message; starring or re-rendering a long thread must not
            // throw the reader back down to it.
            if (previousScroll === null || wasAtBottom) thread.scrollTop = thread.scrollHeight;
            else thread.scrollTop = previousScroll;
            // Opening a thread from a search is the one case where the newest message is
            // not what the reader wants: land on the words that matched instead.
            if (previousScroll === null && state.search.trim()) {
                const hit = thread.querySelector("mark.cr-mail-hit");
                if (hit) {
                    const offset = hit.getBoundingClientRect().top - thread.getBoundingClientRect().top;
                    thread.scrollTop = Math.max(0, thread.scrollTop + offset - 60);
                }
            }
        }
        fitCourseHints(reader);
        state.readerConvId = conv.id;
        bindReader(reader, conv);
        if (replyHadFocus) {
            const nextReply = reader.querySelector("#cr-mail-reply-text");
            if (nextReply) {
                nextReply.focus();
                if (replySelection) {
                    const start = Math.min(replySelection[0], nextReply.value.length);
                    const end = Math.min(replySelection[1], nextReply.value.length);
                    try { nextReply.setSelectionRange(start, end); } catch (_) { /* type mismatch */ }
                }
            }
        }
    }

    function bindReader(reader, conv) {
        const textarea = reader.querySelector("#cr-mail-reply-text");
        if (textarea) {
            textarea.addEventListener("input", () => {
                state.lastReply = textarea.value;
                state.replyDrafts[conv.id] = textarea.value;
                if (!textarea.value) delete state.replyDrafts[conv.id];
            });
            textarea.addEventListener("keydown", (e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    sendReply(conv.id, textarea.value);
                }
            });
        }
        const form = reader.querySelector("#cr-mail-reply-form");
        if (form) {
            form.addEventListener("submit", (e) => {
                e.preventDefault();
                sendReply(conv.id, textarea ? textarea.value : state.lastReply);
            });
        }
        if (state.mobileReader) {
            const back = reader.querySelector(".cr-mail-back-list");
            if (back) back.tabIndex = 0;
        }
    }

    function messageHtml(msg, conv) {
        if (msg.generated) {
            return `<div class="cr-mail-msg is-generated"><span>${sanitizeMessageHtml(msg.body)}</span></div>`;
        }
        const mine = messageIsMine(msg);
        const author = messageAuthorName(msg, conv);
        const authorPerson = participantsOf(conv).find((person) => Number(person.id) === Number(msg.author_id));
        const authorPronouns = personPronouns(authorPerson);
        const authorContext = conv.context_name || t("mail_direct_message", "Direct message");
        const forwarded = Array.isArray(msg.forwarded_messages) ? msg.forwarded_messages : [];
        const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
        return `
            <article class="cr-mail-msg${mine ? " is-me" : ""}">
                ${avatarHtml(author, messageAuthorAvatar(msg, conv))}
                <div class="cr-mail-msg-content">
                    <div class="cr-mail-msg-head">
                        <div class="cr-mail-msg-head-line">
                            <span class="cr-mail-msg-author">${esc(author)}</span>
                            ${mine ? `<span class="cr-mail-msg-you">${esc(t("mail_you", "You"))}</span>` : ""}
                            <time datetime="${esc(msg.created_at || "")}" title="${esc(fullTime(msg.created_at))}">${esc(formatMessageTime(msg.created_at))}</time>
                        </div>
                        <div class="cr-mail-msg-author-context">${authorPronouns ? `<span class="cr-mail-pronouns">${esc(authorPronouns)}</span><span aria-hidden="true"> · </span>` : ""}${esc(authorContext)}</div>
                    </div>
                    <div class="cr-mail-msg-body">${sanitizeMessageHtml(msg.body)}</div>
                    ${forwarded.map((forward) => `
                        <div class="cr-mail-forward">
                            <div class="cr-mail-forward-head">${esc(t("mail_forwarded", "Forwarded message"))} · ${esc(messageAuthorName(forward, conv))} · ${esc(listTime(forward.created_at))}</div>
                            <div class="cr-mail-msg-body">${sanitizeMessageHtml(forward.body)}</div>
                        </div>`).join("")}
                    ${attachments.length ? `
                        <div class="cr-mail-attachments">
                            ${attachments.map((att) => attachmentHtml(att)).join("")}
                        </div>` : ""}
                    ${mediaCommentHtml(msg.media_comment)}
                </div>
            </article>`;
    }

    function attachmentUrl(att) {
        if (!att) return "";
        if (att.url) {
            const safe = safeUrl(att.url, false);
            if (safe) {
                try {
                    const resolved = new URL(safe, location.origin);
                    if (resolved.protocol === "http:" || resolved.protocol === "https:") return resolved.href;
                } catch (_) { /* fall through to the id path */ }
            }
        }
        if (att.id) return domain() + "/files/" + encodeURIComponent(att.id) + "/download?download_frd=1";
        return "";
    }

    function mediaCommentHtml(media) {
        if (!media) return "";
        const url = attachmentUrl(media);
        if (!url) return "";
        const rawType = String(media.media_type || media["content-type"] || media.content_type || "").toLowerCase();
        const label = media.display_name || t("mail_media", "Media comment");
        if (rawType.includes("audio")) {
            return `<div class="cr-mail-media"><audio controls preload="none" src="${esc(url)}"></audio><span>${esc(label)}</span></div>`;
        }
        if (rawType.includes("video")) {
            return `<div class="cr-mail-media"><video controls preload="metadata" src="${esc(url)}"></video><span>${esc(label)}</span></div>`;
        }
        return `<div class="cr-mail-media"><a class="cr-mail-attachment" href="${esc(url)}" target="_blank" rel="noopener noreferrer"><span class="cr-mail-attachment-icon">${icon("paperclip", 15)}</span><span class="cr-mail-attachment-name">${esc(label)}</span></a></div>`;
    }

    function attachmentHtml(att) {
        const name = att.display_name || att.filename || t("mail_attachment", "Attachment");
        const url = attachmentUrl(att);
        const size = Number(att.size);
        const sizeLabel = Number.isFinite(size) && size > 0
            ? (size > 1048576 ? (size / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(size / 1024)) + " KB")
            : "";
        const content = `<span class="cr-mail-attachment-icon">${icon("paperclip", 15)}</span>
            <span class="cr-mail-attachment-name">${esc(name)}</span>
            ${sizeLabel ? `<span class="cr-mail-attachment-size">${esc(sizeLabel)}</span>` : ""}`;
        if (!url) return `<span class="cr-mail-attachment is-disabled">${content}</span>`;
        return `<a class="cr-mail-attachment" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${content}</a>`;
    }

    async function openConversationById(id, initial) {
        const convId = Number(id);
        if (!convId) return;
        state.openId = convId;
        state.mobileReader = true;
        const optimisticRow = rowFor(convId);
        if (optimisticRow && isUnread(optimisticRow)) {
            optimisticRow.workflow_state = "read";
            setWorkflowOverride(convId, "read");
            rememberReadState(convId, "read", optimisticRow);
            if (state.unreadCount !== null) {
                state.unreadCount = Math.max(0, Number(state.unreadCount) - 1);
            }
            updateRowReadDom(convId);
            renderRail();
        }
        if (state.readerConvId !== convId) state.readerConvId = null;
        state.confirmDelete = null;
        state.detailError = "";
        state.lastReply = state.replyDrafts[convId] || "";
        if (!state.detail || Number(state.detail.id) !== convId) {
            state.replyRecipients = [];
            state.replyQuery = "";
            state.replyResults = [];
            state.replySearching = false;
            clearTimeout(replyRecipientTimer);
            replyRecipientGen++;
        }
        state.detailLoading = true;
        const sameDetail = state.detail && Number(state.detail.id) === convId;
        if (!sameDetail) state.detail = null;
        const gen = ++state.detailGen;
        if (fakeMailOn()) {
            const row = optimisticRow || (state.list || []).find((conv) => Number(conv.id) === convId);
            state.detail = buildFakeDetail(row);
            state.detailLoading = false;
            if (state.detail && !state.replyRecipients.length) state.replyRecipients = defaultReplyRecipients(state.detail);
            renderReader();
            syncListSelection();
            return;
        }
        await ensureSelfId();
        if (gen !== state.detailGen) return;
        if (!sameDetail) {
            const cached = await readMailCache("detail_" + convId);
            if (gen !== state.detailGen) return;
            if (cached && cached.data && Number(cached.data.id) === convId) {
                state.detail = cached.data;
                state.detailLoading = false;
                if (!state.replyRecipients.length) state.replyRecipients = defaultReplyRecipients(state.detail);
                setWorkflowOverride(convId, "read");
            }
        }
        renderReader();
        syncListSelection();
        try {
            const params = new URLSearchParams({ auto_mark_as_read: "true" });
            params.append("include[]", "participant_avatars");
                const detail = await getJson(domain() + "/api/v1/conversations/" + convId + "?" + params.toString());
            if (gen !== state.detailGen) return;
            state.detail = detail;
            if (!state.replyRecipients.length) state.replyRecipients = defaultReplyRecipients(detail);
            writeMailCache("detail_" + convId, detail);
            const serverUnread = detail.workflow_state === "unread";
            const row = state.list.find((conv) => Number(conv.id) === convId);
            if (row) {
                const wasUnread = isUnread(row);
                row.workflow_state = "read";
                if (wasUnread && state.unreadCount !== null) {
                    state.unreadCount = Math.max(0, Number(state.unreadCount) - 1);
                }
            }
            detail.workflow_state = detail.workflow_state === "unread" ? "read" : detail.workflow_state;
            setWorkflowOverride(convId, "read");
            // auto_mark_as_read does not always stick on Canvas' side: when the
            // detail still reports unread the write is retried, and the local
            // record keeps the row (and the badge) read either way.
            if (serverUnread) queueReadPush(convId, "read");
            rememberReadState(convId, "read", row || detail);
            updateRowReadDom(convId);
            // The row preview can change while reading a conversation another person
            // just replied to; fold the fresh counters back into the list.
            if (row) {
                row.message_count = detail.message_count;
                row.last_message = detail.last_message;
                row.last_message_at = detail.last_message_at;
                row.starred = detail.starred;
                // The row may have just become the newest conversation again.
                bumpListVersion();
            }
            refreshUnreadIndex();
            publishUnreadCount();
        } catch (error) {
            if (gen !== state.detailGen) return;
            state.detailError = (error && error.message) || String(error);
        } finally {
            if (gen === state.detailGen) {
                state.detailLoading = false;
                renderRail();
                syncListSelection();
                updateRowReadDom(convId);
                renderReader();
            }
        }
    }

    async function loadConversation(id, options) {
        const silent = !!(options && options.silent);
        if (!silent) return openConversationById(id, true);
        // Fake mail has nothing to refresh and nothing real to ask for.
        if (fakeMailOn()) return;
        try {
            // Refreshing what is already open must not silently mark it read.
            const params = new URLSearchParams({ auto_mark_as_read: "false" });
            params.append("include[]", "participant_avatars");
            const detail = await getJson(domain() + "/api/v1/conversations/" + id + "?" + params.toString());
            if (state.openId === Number(id)) {
                state.detail = detail;
                if (!state.replyRecipients.length) state.replyRecipients = defaultReplyRecipients(detail);
                writeMailCache("detail_" + id, detail);
                renderReader();
            }
        } catch (_) { /* the visible copy is still usable */ }
    }


    // ---------------------------------------------------------------------
    // Writes: star, archive, read state, delete, reply
    // ---------------------------------------------------------------------
    function rowFor(id) {
        return state.list.find((conv) => Number(conv.id) === Number(id)) || null;
    }

    function detailFor(id) {
        return (state.detail && Number(state.detail.id) === Number(id)) ? state.detail : null;
    }

    function setWorkflowOverride(id, workflow) {
        state.workflowOverrides.set(Number(id), { state: workflow, at: Date.now() });
    }

    function applyWorkflowOverrides(list) {
        const now = Date.now();
        list.forEach((conv) => {
            const override = state.workflowOverrides.get(Number(conv.id));
            if (!override) return;
            if (now - override.at > 10 * 60 * 1000) {
                state.workflowOverrides.delete(Number(conv.id));
                return;
            }
            if (conv.serverWorkflowState === undefined) conv.serverWorkflowState = conv.workflow_state;
            conv.workflow_state = override.state;
        });
    }

    // ---------------------------------------------------------------------
    // Local read state (survives reloads and drives the sidebar badge)
    // ---------------------------------------------------------------------
    function readStoreKey() {
        return READ_STORE_PREFIX + encodeURIComponent(location.origin) + "_" + (state.userId || "anon");
    }

    function pruneReadOverrides() {
        const now = Date.now();
        state.readOverrides.forEach((entry, id) => {
            if (!entry || !entry.at || now - entry.at > READ_STORE_TTL_MS) state.readOverrides.delete(id);
        });
    }

    function loadReadStore() {
        const key = readStoreKey();
        // Reload when the user id turns up after the first attempt: the store is
        // namespaced per account.
        if (state.readStoreLoaded && state.readStoreKey === key) return Promise.resolve();
        state.readStoreLoaded = true;
        state.readStoreKey = key;
        return new Promise((resolve) => {
            try {
                chrome.storage.local.get(key, (stored) => {
                    const entry = !chrome.runtime.lastError && stored && stored[key];
                    const data = entry && entry.data;
                    if (data && typeof data === "object") {
                        Object.keys(data).forEach((id) => {
                            const item = data[id];
                            if (!item || !item.at || !item.state) return;
                            state.readOverrides.set(Number(id), item);
                        });
                    }
                    pruneReadOverrides();
                    applyReadOverrides(state.list);
                    refreshUnreadIndex();
                    if (mounted) {
                        renderRail();
                        renderList();
                    }
                    resolve();
                });
            } catch (_) { resolve(); }
        });
    }

    function saveReadStore() {
        clearTimeout(state.readStoreTimer);
        state.readStoreTimer = setTimeout(() => {
            state.readStoreTimer = 0;
            const data = {};
            state.readOverrides.forEach((entry, id) => { data[id] = entry; });
            try {
                chrome.storage.local.set({ [readStoreKey()]: { at: Date.now(), data } });
            } catch (_) { /* extension context gone */ }
        }, 250);
    }

    function readOverrideFor(conv) {
        if (!conv) return null;
        const entry = state.readOverrides.get(Number(conv.id));
        if (!entry || !entry.state) return null;
        if (entry.state === "unread") return "unread";
        // A message newer than the moment it was read means unread again.
        const readAt = Number(entry.at) || 0;
        return convTimestamp(conv) > readAt + 1000 ? null : "read";
    }

    function applyReadOverrides(list) {
        (list || []).forEach((conv) => {
            if (!conv) return;
            // An archived conversation has no read/unread bit to show.
            if (isArchived(conv)) return;
            const override = readOverrideFor(conv);
            if (!override) return;
            if (conv.serverWorkflowState === undefined) conv.serverWorkflowState = conv.workflow_state;
            conv.workflow_state = override;
        });
    }

    // Remember a read/unread decision locally, nudge Canvas and keep the
    // published (sidebar) unread count in step.
    function rememberReadState(id, want, conv) {
        const convId = Number(id);
        if (!convId) return;
        const row = conv || rowFor(convId) || detailFor(convId) || null;
        state.readOverrides.set(convId, {
            state: want === "unread" ? "unread" : "read",
            at: Date.now(),
            lastMessageAt: row ? (row.last_message_at || null) : null,
        });
        if (state.unreadIds) {
            if (want === "unread") state.unreadIds.add(convId);
            else state.unreadIds.delete(convId);
        }
        pruneReadOverrides();
        saveReadStore();
        publishUnreadCount();
    }

    // Canvas writes are retried a few times when they fail: an unread state that
    // never reached the server is exactly what desyncs the badge.
    function queueReadPush(id, want) {
        const convId = Number(id);
        if (!convId) return;
        const previous = readPushQueue.get(convId);
        readPushQueue.set(convId, { state: want === "unread" ? "unread" : "read", tries: (previous && previous.tries) || 0 });
    }

    async function flushReadPushes() {
        if (!mounted || state.readPushing || !readPushQueue.size) return;
        state.readPushing = true;
        try {
            for (const [id, entry] of Array.from(readPushQueue.entries())) {
                try {
                    await putConversation(id, [["conversation[workflow_state]", entry.state]]);
                    readPushQueue.delete(id);
                } catch (_) {
                    const tries = (entry.tries || 0) + 1;
                    if (tries >= 4) readPushQueue.delete(id);
                    else readPushQueue.set(id, { ...entry, tries });
                }
            }
        } finally {
            state.readPushing = false;
        }
    }

    function syncListSelection() {
        if (!root) return;
        root.querySelectorAll(".cr-mail-row").forEach((row) => {
            row.classList.toggle("is-active", Number(row.dataset.id) === Number(state.openId));
        });
    }

    function updateRowReadDom(id) {
        if (!root) return;
        const rowEl = root.querySelector('.cr-mail-row[data-id="' + CSS.escape(String(id)) + '"]');
        if (!rowEl) return;
        const conv = rowFor(id);
        const unread = conv ? isUnread(conv) : false;
        rowEl.classList.toggle("is-unread", unread);
        const dot = rowEl.querySelector(".cr-mail-unread-dot");
        if (!unread) { if (dot) dot.remove(); return; }
        if (!dot) {
            const name = rowEl.querySelector(".cr-mail-row-name");
            if (name) name.insertAdjacentHTML("afterbegin", '<span class="cr-mail-unread-dot" aria-hidden="true"></span>');
        }
    }

    function applyLocal(id, patch) {
        const row = rowFor(id);
        const detail = detailFor(id);
        if (row) Object.assign(row, patch);
        if (detail) Object.assign(detail, patch);
        // workflow_state decides the section, timestamps decide the order.
        bumpListVersion();
    }

    async function putConversation(id, pairs) {
        // Fake mail has no server-side conversation: star/read/archive stay on screen only.
        if (fakeMailOn()) return {};
        return postForm("/api/v1/conversations/" + id, pairs, "PUT");
    }

    async function toggleStar(id) {
        const conv = detailFor(id) || rowFor(id);
        if (!conv) return;
        const next = !conv.starred;
        applyLocal(id, { starred: next });
        renderList();
        renderReader();
        try {
            await putConversation(id, [["conversation[starred]", next ? "true" : "false"]]);
            if (state.folder === "starred") loadFolder("starred", { silent: true, keepFilters: true });
        } catch (error) {
            applyLocal(id, { starred: !next });
            renderList();
            renderReader();
            showToast((error && error.message) || t("mail_action_failed", "That didn't work. Try again."), "error");
        }
    }

    async function setWorkflow(id, workflow, options) {
        const row = rowFor(id);
        const detail = detailFor(id);
        const previous = readOverrideFor(detail || row) || (detail && detail.workflow_state) || (row && row.workflow_state) || "read";
        const wasUnread = previous === "unread";
        const nowUnread = workflow === "unread";
        applyLocal(id, { workflow_state: workflow });
        setWorkflowOverride(id, workflow);
        rememberReadState(id, workflow === "unread" ? "unread" : "read", row || detail);
        if (wasUnread !== nowUnread && state.unreadCount !== null) {
            state.unreadCount = Math.max(0, Number(state.unreadCount) + (nowUnread ? 1 : -1));
        }
        renderRail();
        renderList();
        renderReader();
        try {
            await putConversation(id, [["conversation[workflow_state]", workflow]]);
            if (!(options && options.quiet)) {
                if (workflow === "archived") showToast(t("mail_archived", "Conversation archived"));
                else if (workflow === "unread") showToast(t("mail_marked_unread", "Marked as unread"));
            }
            const leaving = (workflow === "archived" && state.folder !== "archived") ||
                (workflow === "read" && state.folder === "archived");
            if (leaving && state.openId === Number(id)) {
                state.openId = null;
                state.detail = null;
                state.mobileReader = false;
            }
            if (leaving) {
                loadFolder(state.folder, { silent: true, keepFilters: true });
            } else {
                // Don't refetch right away: Canvas can still report the old
                // workflow state for a moment and wipe the new unread dot.
                writeMailCache("list_" + state.folder, state.list, {
                    hasMore: state.listHasMore,
                    next: state.listNextUrl,
                    complete: state.listComplete,
                });
            }
            refreshUnreadIndex();
            publishUnreadCount();
            renderList();
            renderReader();
        } catch (error) {
            // The local record stays: the badge and the row must not flip back to
            // a state the user already chose. The write is retried in the
            // background instead of being thrown away.
            queueReadPush(id, workflow === "unread" ? "unread" : "read");
            renderList();
            renderReader();
            showToast((error && error.message) || t("mail_action_failed", "That didn't work. Try again."), "error");
        }
    }

    function toggleRead(id) {
        const conv = detailFor(id) || rowFor(id);
        if (!conv) return;
        setWorkflow(id, isUnread(conv) ? "read" : "unread");
    }

    async function deleteConversation(id) {
        state.confirmDelete = null;
        const row = rowFor(id);
        if (fakeMailOn()) {
            // Drop the fake row locally; nothing real to delete.
            state.list = (state.list || []).filter((conv) => Number(conv.id) !== Number(id));
            if (Number(state.openId) === Number(id)) {
                state.openId = null;
                state.detail = null;
            }
            bumpListVersion();
            renderList();
            renderReader();
            renderRail();
            return;
        }
        try {
            const response = await pageFetch(domain() + "/api/v1/conversations/" + id, {
                method: "DELETE",
                headers: {
                    accept: "application/json",
                    "X-CSRF-Token": csrfToken(),
                    "X-Requested-With": "XMLHttpRequest",
                },
            });
            if (!response.ok) throw new Error(await errorMessage(response));
            // The list may have been replaced by a background refresh while the
            // DELETE was in flight, so match by id instead of a saved index.
            state.list = state.list.filter((conv) => Number(conv.id) !== Number(id));
            bumpListVersion();
            removeMailCache("detail_" + id);
            state.workflowOverrides.delete(Number(id));
            state.readOverrides.delete(Number(id));
            saveReadStore();
            if (state.unreadIds) state.unreadIds.delete(Number(id));
            if (state.openId === Number(id)) {
                state.openId = null;
                state.detail = null;
                state.mobileReader = false;
            }
            if (row && isUnread(row) && state.unreadCount !== null) {
                state.unreadCount = Math.max(0, Number(state.unreadCount) - 1);
            }
            renderRail();
            renderList();
            renderReader();
            showToast(t("mail_deleted", "Conversation deleted"));
            loadUnreadCount();
            loadFolder(state.folder, { silent: true, keepFilters: true });
            publishUnreadCount();
        } catch (error) {
            showToast((error && error.message) || t("mail_action_failed", "That didn't work. Try again."), "error");
        }
    }

    function textToHtml(text) {
        return esc(String(text || "").trim()).replace(/\r?\n/g, "<br>");
    }

    async function sendReply(id, text) {
        const body = String(text || "").trim();
        if (!body || state.replySending) return;
        if (fakeMailOn()) {
            // The conversation is generated, so there is nothing to reply to.
            showToast(t("mail_fake_no_reply", "This is fake mail - replies are turned off."), "error");
            return;
        }
        if (!state.replyRecipients.length) {
            showToast(t("mail_need_recipient", "Add at least one recipient."), "error");
            return;
        }
        state.replySending = true;
        renderReader();
        const pairs = [["body", textToHtml(body)]];
        state.replyRecipients.forEach((recipient) => pairs.push(["recipients[]", recipient.id]));
        try {
            await postForm("/api/v1/conversations/" + id + "/add_message", pairs);
            state.lastReply = "";
            delete state.replyDrafts[id];
            state.replyRecipients = [];
            state.replyQuery = "";
            state.replyResults = [];
            state.replySearching = false;
            state.replySending = false;
            showToast(t("mail_reply_sent", "Reply sent"));
            await loadConversation(id, { silent: true });
            loadFolder(state.folder, { silent: true, keepFilters: true });
            loadUnreadCount();
            renderReader();
        } catch (error) {
            state.replySending = false;
            renderReader();
            showToast((error && error.message) || t("mail_action_failed", "That didn't work. Try again."), "error");
        }
    }

    // ---------------------------------------------------------------------
    // Compose
    // ---------------------------------------------------------------------
    let recipientGen = 0;

    function openCompose() {
        state.railOpen = false;
        if (root) root.classList.remove("cr-mail-rail-open");
        recipientGen++;
        clearTimeout(recipientTimer);
        state.compose = {
            mode: "new",
            lockedContextName: "",
            recipients: [],
            subject: "",
            body: "",
            contextCode: "",
            individual: false,
            attachments: [],
            query: "",
            results: [],
            searching: false,
            sending: false,
            confirmClose: false,
            error: "",
        };
        renderCompose();
        focusComposeInput();
        loadActiveContexts();
        loadCourseDirectory();
        loadCourseColors();
    }

    /*
    A recipient handed over by the global search's "@mail name" shortcut. The search stores it
    and navigates here, so the compose opens with that person already in the To field - which is
    the whole point of the shortcut. Anything older than a minute is a stale leftover.
    */
    // Slight dim behind the floating compose (the inbox has its own backdrop).
    const QUICK_COMPOSE_DIM = "rgba(8, 10, 14, .35)";
    const PENDING_RECIPIENT_KEY = "cr_mail_pending_recipient";

    /*
    The course a message is filed under. Canvas treats a message with no context as a direct
    message; when the person shares a course with the user we send it as that course's message
    instead (the compose's own "Course or group" select still shows and can change it).

    The compose drops a context it cannot find in its option list, and that list is filled from
    an async fetch - so wait for it, then apply the course exactly once. A course the user turns
    out not to be in falls back to a direct message instead of fighting the select.
    */
    function applyComposeContextWhenReady(contextCode, tries, session) {
        const attempt = tries || 0;
        // Only ever touch the compose this was started for: a retry must not land on a newer one.
        if (!contextCode || !state.compose || (session && state.compose !== session)) return;
        // Until the course list arrives, "not in the list" only means "not yet".
        const listLoaded = state.activeCourseList.length > 0 || state.activeGroupList.length > 0;
        if (!listLoaded) {
            if (attempt < 20) setTimeout(() => applyComposeContextWhenReady(contextCode, attempt + 1, session), 150);
            return;
        }
        // Applied exactly once: a course the user is not actually in falls back to a direct
        // message instead of fighting the compose's own option list.
        const known = state.activeCourseList.some((course) => String(course.id) === String(contextCode))
            || state.activeGroupList.some((group) => String(group.id) === String(contextCode));
        state.compose.contextCode = known ? contextCode : "";
        // In place: a full re-render here dropped whatever the user had already typed.
        updateComposeContextOptions();
        refreshComposeToPlaceholder();
    }

    // Open the compose with this person already in the To field. Returns false when there is
    // nothing to compose into (no inbox and no quick compose host, or a draft is already open).
    function composeToPerson(person, contextCode) {
        if (!person || person.id === undefined || person.id === null) return false;
        if (state.compose) return false;
        if (!mounted && !quickRoot) return false;
        openCompose();
        if (!state.compose) return false;
        state.compose.recipients.push({
            id: person.id,
            name: person.name || String(person.id),
            avatar_url: person.avatar_url || "",
            pronouns: person.pronouns || "",
        });
        state.compose.prefilledRecipients = state.compose.recipients.length;
        if (contextCode) state.compose.contextCode = contextCode;
        renderCompose();
        focusComposeInput();
        if (contextCode) applyComposeContextWhenReady(contextCode, 0, state.compose);
        return true;
    }

    /*
    Quick compose: the same compose dialog over whatever page the user is on, without taking
    over the inbox. A bare shell is mounted (rail/list/reader hidden by `.cr-mail-quick`) and
    torn down as soon as the dialog closes.
    */
    function openQuickCompose(person, contextCode) {
        if (mounted) return composeToPerson(person, contextCode);
        if (!looksLikeCanvasPage() || !document.body) return false;
        if (quickRoot) closeQuickCompose();
        quickRoot = buildShell();
        quickRoot.classList.add("cr-mail-quick");
        // Inline as well as in the stylesheet: the dim must show even if the rule is missing
        // from a stale injected sheet or loses the cascade to something else.
        quickRoot.style.background = QUICK_COMPOSE_DIM;
        document.body.appendChild(quickRoot);
        root = quickRoot;
        document.documentElement.classList.add("cr-mail-quick-open");
        document.addEventListener("keydown", onQuickComposeKeydown, true);
        bindQuickComposeScrollLock();
        if (!composeToPerson(person, contextCode)) {
            closeQuickCompose();
            return false;
        }
        return true;
    }

    function closeQuickCompose() {
        if (!quickRoot) return;
        document.removeEventListener("keydown", onQuickComposeKeydown, true);
        unbindQuickComposeScrollLock();
        try { quickRoot.remove(); } catch (_) { /* already gone */ }
        if (root === quickRoot) root = null;
        quickRoot = null;
        document.documentElement.classList.remove("cr-mail-quick-open");
        if (!mounted && document.documentElement.classList.contains(HTML_CLASS)) {
            document.documentElement.classList.remove(HTML_CLASS);
        }
    }

    let quickRoot = null;

    /*
    Quick compose floats over the page the user is on. Canvas scrolls its own containers
    (#content / .ic-Layout-contentWrapper), not <body>, so the CSS overflow lock alone let the
    page drift behind the dialog - and a fixed overlay over a transformed page would drift with
    it. Block page scrolling while the dialog is up; the dialog's own scrollers still work.
    */
    function onQuickComposeScroll(event) {
        if (!quickRoot) return;
        const target = event.target;
        if (target && target.closest && target.closest(".cr-mail-modal, .cr-mail-suggest, .cr-mail-recipient-chips, .cr-mail-field")) return;
        event.preventDefault();
    }

    function bindQuickComposeScrollLock() {
        document.addEventListener("wheel", onQuickComposeScroll, { passive: false, capture: true });
        document.addEventListener("touchmove", onQuickComposeScroll, { passive: false, capture: true });
    }

    function unbindQuickComposeScrollLock() {
        document.removeEventListener("wheel", onQuickComposeScroll, { capture: true });
        document.removeEventListener("touchmove", onQuickComposeScroll, { capture: true });
    }

    // Escape closes the quick compose (the inbox path binds its own key handler on mount).
    function onQuickComposeKeydown(event) {
        if (!quickRoot) return;
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        try { closeCompose(); } catch (_) { closeQuickCompose(); }
    }

    async function consumePendingRecipient() {
        let pending = null;
        try {
            const stored = await chrome.storage.local.get(PENDING_RECIPIENT_KEY);
            pending = stored && stored[PENDING_RECIPIENT_KEY];
        } catch (_) {
            return;
        }
        if (!pending || pending.id === undefined || pending.id === null) return;
        try { chrome.storage.local.remove(PENDING_RECIPIENT_KEY); } catch (_) { /* context gone */ }
        if (Date.now() - (pending.at || 0) > 60000) return;
        composeToPerson(pending, pending.contextCode || "");
    }

    // Used by the global search: compose in place, or over the current page ("quick compose").
    try {
        window.__crMailComposeTo = (person, contextCode) => {
            try { return composeToPerson(person, contextCode); } catch (_) { return false; }
        };
        window.__crMailQuickCompose = (person, contextCode) => {
            try { return openQuickCompose(person, contextCode); } catch (_) { return false; }
        };
    } catch (_) { /* no window */ }

    function openForward(conv) {
        if (!conv) return;
        state.railOpen = false;
        if (root) root.classList.remove("cr-mail-rail-open");
        recipientGen++;
        clearTimeout(recipientTimer);
        state.compose = {
            mode: "forward",
            lockedContextName: conv.context_name || t("mail_direct_message", "Direct message"),
            recipients: [],
            subject: conv.subject || t("mail_no_subject", "(no subject)"),
            body: "",
            contextCode: conv.context_code || "",
            individual: false,
            attachments: [],
            query: "",
            results: [],
            searching: false,
            sending: false,
            confirmClose: false,
            error: "",
        };
        renderCompose();
        focusComposeInput();
        loadCourseDirectory();
        loadCourseColors();
    }

    function closeCompose() {
        const compose = state.compose;
        if (!compose) return;
        // A draft with text is too easy to lose with one stray Escape. Forwarded
        // subjects are pre-filled and locked, so they do not count as a draft.
        const isForward = compose.mode === "forward";
        // Recipients that were filled in for the user (the "@mail name" handoff) are not a
        // draft: closing an untouched compose closes it, no prompt.
        const extraRecipients = Math.max(0, compose.recipients.length - (compose.prefilledRecipients || 0));
        const hasDraft = compose.body.trim() || compose.attachments.length || extraRecipients > 0
            || (!isForward && compose.subject.trim());
        if (!compose.confirmClose && hasDraft) {
            compose.confirmClose = true;
            renderCompose();
            return;
        }
        state.compose = null;
        recipientGen++;
        clearTimeout(recipientTimer);
        renderCompose();
        // Quick compose lives only as long as its dialog.
        closeQuickCompose();
    }

    function focusComposeInput() {
        requestAnimationFrame(() => {
            const input = root && root.querySelector("#cr-mail-to");
            if (input) input.focus();
        });
    }

    function suggestionHintInfo(result) {
        if (!result) return { text: "", fallback: "", title: "", courses: false };
        if (result.type === "user" || result.full_name) {
            const ids = result.common_courses ? Object.keys(result.common_courses) : [];
            if (!ids.length) {
                const person = t("mail_person", "Person");
                return { text: person, fallback: person, title: person, courses: false };
            }
            const names = ids.map((id) => state.courseNameById[String(id)]).filter(Boolean);
            const fallback = ids.length === 1
                ? t("mail_shared_class_count", "1 shared class")
                : t("mail_shared_classes_count", "{{N}} shared classes").replace("{{N}}", String(ids.length));
            if (names.length !== ids.length) {
                return { text: fallback, fallback, title: fallback, courses: false };
            }
            return { text: names.join(", "), fallback, title: names.join(", "), courses: true };
        }
        if (result.user_count) {
            const text = t("mail_recipients_count", "{{N}} people").replace("{{N}}", String(result.user_count));
            return { text, fallback: text, title: text, courses: false };
        }
        const text = result.type === "group" ? t("mail_group", "Group") : t("mail_course", "Course");
        return { text, fallback: text, title: text, courses: false };
    }

    function suggestionHint(result) {
        return suggestionHintInfo(result).text;
    }

    function fitCourseHints(scope) {
        const host = scope || root;
        if (!host) return;
        host.querySelectorAll(".cr-mail-suggest-hint[data-course-fallback]").forEach((el) => {
            if (el.scrollWidth > el.clientWidth + 1) el.textContent = el.dataset.courseFallback;
        });
    }

    function safeCourseColor(value) {
        return /^#[0-9a-f]{3,8}$/i.test(String(value || "")) ? String(value) : "";
    }

    function courseColorForCode(code) {
        if (!state.showCourseColors || !code) return "";
        return safeCourseColor(state.courseColors[String(code)]);
    }

    async function loadCourseColors() {
        if (state.courseColorsLoaded) return;
        try {
            const data = await getJson(domain() + "/api/v1/users/self/colors");
            state.courseColors = (data && data.custom_colors) || {};
        } catch (_) { state.courseColors = {}; }
        state.courseColorsLoaded = true;
        renderRail();
        updateComposeContextOptions();
    }

    async function loadCourseDirectory() {
        if (state.courseDirectoryLoaded || state.courseDirectoryLoading) return;
        state.courseDirectoryLoading = true;
        try {
            const result = await fetchPages(domain() + "/api/v1/courses?per_page=100", 3);
            result.items.forEach((course) => {
                if (course && course.id && course.name) state.courseNameById[String(course.id)] = course.name;
            });
        } catch (_) { /* hints fall back to the shared-class count */ }
        state.courseDirectoryLoading = false;
        state.courseDirectoryLoaded = true;
        updateSuggestionsOnly();
        updateReplySuggestionsOnly();
    }

    function formatFileSize(bytes) {
        const size = Number(bytes);
        if (!Number.isFinite(size) || size <= 0) return "";
        if (size >= 1048576) return (size / 1048576).toFixed(size >= 10485760 ? 0 : 1) + " MB";
        return Math.max(1, Math.round(size / 1024)) + " KB";
    }

    function composeContextOptions(selected) {
        const options = [`<option value="">${esc(t("mail_no_course", "No course / direct message"))}</option>`];
        // The course was applied before its list arrived: show it selected instead of letting
        // the select sit on "No course" until the fetch lands (that also made the first
        // recipient search unscoped). Only while the list is still unknown - a course that is
        // genuinely not in a loaded list belongs to the caller's "drop it" logic.
        const listsPending = state.activeContextsLoading || (!state.activeCourseList.length && !state.activeGroupList.length);
        const knownContext = state.activeCourseList.some((course) => String(course.id) === String(selected))
            || state.activeGroupList.some((group) => String(group.id) === String(selected));
        if (selected && !knownContext && listsPending) {
            options.push(`<option value="${esc(selected)}" selected>${esc(t("mail_course_pending", "Course"))}</option>`);
        }
        if (state.activeCourseList.length) {
            options.push(`<optgroup label="${esc(t("mail_courses", "Courses"))}">`);
            state.activeCourseList.forEach((course) => {
                const color = courseColorForCode(course.id);
                options.push(`<option value="${esc(course.id)}"${course.id === selected ? " selected" : ""}${color ? ` style="color:${esc(color)} !important"` : ""}>${esc(course.name)}</option>`);
            });
            options.push("</optgroup>");
        }
        if (state.activeGroupList.length) {
            options.push(`<optgroup label="${esc(t("mail_groups", "Groups"))}">`);
            state.activeGroupList.forEach((group) => {
                const color = courseColorForCode(group.id);
                options.push(`<option value="${esc(group.id)}"${group.id === selected ? " selected" : ""}${color ? ` style="color:${esc(color)} !important"` : ""}>${esc(group.name)}</option>`);
            });
            options.push("</optgroup>");
        }
        if (!state.activeCourseList.length && !state.activeGroupList.length && state.activeContextsLoading) {
            options.push(`<option value="" disabled>${esc(t("mail_loading_courses", "Loading courses…"))}</option>`);
        }
        return options.join("");
    }

    function updateComposeContextOptions() {
        if (!root || !state.compose) return;
        const select = root.querySelector("#cr-mail-context");
        if (!select) return;
        const value = state.compose.contextCode || "";
        select.innerHTML = composeContextOptions(value);
        // "Known" has to be judged against the lists, not the rendered options - the pending
        // placeholder would otherwise always look like a real option.
        const exists = state.activeCourseList.some((course) => String(course.id) === value)
            || state.activeGroupList.some((group) => String(group.id) === value);
        // Only drop the context once the list is actually known to be complete - dropping it
        // mid-load was why the compose "lost" its course and searched the wrong scope.
        const listReady = !state.activeContextsLoading && (state.activeCourseList.length > 0 || state.activeGroupList.length > 0);
        if (value && !exists && listReady) state.compose.contextCode = "";
        select.value = state.compose.contextCode;
        const dot = root.querySelector("#cr-mail-context-dot");
        if (dot) {
            const color = courseColorForCode(state.compose.contextCode);
            if (color) dot.style.setProperty("--cr-mail-context-color", color);
            else dot.style.removeProperty("--cr-mail-context-color");
        }
    }

    function recipientChipHtml(recipient, index, action) {
        const name = recipient.name || recipient.full_name || String(recipient.id);
        const chipAction = typeof action === "string" ? action : "remove-recipient";
        return `
            <span class="cr-mail-recipient-chip">
                ${avatarHtml(name, recipient.avatar_url, "is-chip")}
                <span class="cr-mail-recipient-chip-name">${esc(name)}</span>
                <button type="button" data-action="${chipAction}" data-index="${index}" title="${esc(t("mail_remove", "Remove"))}" aria-label="${esc(t("mail_remove", "Remove"))}">${icon("close", 15)}</button>
            </span>`;
    }

    function attachmentChipHtml(att, index) {
        const status = att.status || "done";
        const size = formatFileSize(att.size);
        return `
            <span class="cr-mail-attachment-chip${status === "error" ? " is-error" : ""}">
                ${icon("paperclip", 14)}
                <span class="cr-mail-attachment-chip-name">${esc(att.name)}</span>
                ${size ? `<span class="cr-mail-attachment-chip-size">${esc(size)}</span>` : ""}
                ${status === "uploading" ? `<span class="cr-mail-attachment-chip-status">${esc(t("mail_uploading", "Uploading…"))}</span>` : ""}
                ${status === "error" ? `<span class="cr-mail-attachment-chip-status">${esc(att.error || t("mail_upload_failed", "Upload failed"))}</span>` : ""}
                <button type="button" data-action="remove-attachment" data-index="${index}" title="${esc(t("mail_remove", "Remove"))}" aria-label="${esc(t("mail_remove", "Remove"))}">${icon("close", 14)}</button>
            </span>`;
    }

    function attachmentListHtml(compose) {
        if (!compose.attachments.length) return "";
        return compose.attachments.map(attachmentChipHtml).join("");
    }

    function suggestionItemHtml(result, index) {
        const name = personName(result) || result.name || String(result.id);
        const hint = suggestionHintInfo(result);
        return `
            <button type="button" class="cr-mail-suggest-item" role="option" data-action="add-recipient" data-index="${index}">
                ${avatarHtml(name, result.avatar_url, "is-small")}
                <span class="cr-mail-suggest-main">
                    <span class="cr-mail-suggest-name">${esc(name)}${personPronouns(result) ? `<span class="cr-mail-pronouns">${esc(personPronouns(result))}</span>` : ""}</span>
                    <span class="cr-mail-suggest-hint"${hint.courses ? ` data-course-fallback="${esc(hint.fallback)}" title="${esc(hint.title)}"` : ""}>${esc(hint.text)}</span>
                </span>
            </button>`;
    }

    function suggestionEmptyText(compose) {
        if (compose.searching) return t("mail_searching", "Searching…");
        if (compose.query) return t("mail_no_people", "No matching people or courses");
        return "";
    }

    function replySuggestionItemHtml(result, index) {
        const name = personName(result) || result.name || String(result.id);
        const hint = suggestionHintInfo(result);
        return `
            <button type="button" class="cr-mail-suggest-item" role="option" data-action="add-reply-recipient" data-index="${index}">
                ${avatarHtml(name, result.avatar_url, "is-small")}
                <span class="cr-mail-suggest-main">
                    <span class="cr-mail-suggest-name">${esc(name)}${personPronouns(result) ? `<span class="cr-mail-pronouns">${esc(personPronouns(result))}</span>` : ""}</span>
                    <span class="cr-mail-suggest-hint"${hint.courses ? ` data-course-fallback="${esc(hint.fallback)}" title="${esc(hint.title)}"` : ""}>${esc(hint.text)}</span>
                </span>
            </button>`;
    }

    function replySuggestionsHtml() {
        if (state.replyResults.length) {
            return `<div class="cr-mail-suggest" id="cr-mail-reply-suggest" role="listbox">${state.replyResults.map(replySuggestionItemHtml).join("")}</div>`;
        }
        if (state.replySearching) {
            return `<div class="cr-mail-suggest is-empty" id="cr-mail-reply-suggest">${esc(t("mail_searching", "Searching…"))}</div>`;
        }
        if (state.replyQuery.trim()) {
            return `<div class="cr-mail-suggest is-empty" id="cr-mail-reply-suggest">${esc(t("mail_no_people", "No matching people or courses"))}</div>`;
        }
        return `<div class="cr-mail-suggest is-empty" id="cr-mail-reply-suggest" hidden></div>`;
    }

    function updateReplySuggestionsOnly() {
        const container = root && root.querySelector("#cr-mail-reply-suggest");
        if (!container) return;
        if (state.replyResults.length) {
            container.hidden = false;
            container.classList.remove("is-empty");
            container.innerHTML = state.replyResults.map(replySuggestionItemHtml).join("");
            fitCourseHints(container);
            container.scrollTop = 0;
            return;
        }
        container.classList.add("is-empty");
        container.innerHTML = state.replySearching
            ? esc(t("mail_searching", "Searching…"))
            : esc(state.replyQuery.trim() ? t("mail_no_people", "No matching people or courses") : "");
        container.hidden = !state.replySearching && !state.replyQuery.trim();
    }

    async function searchReplyRecipients(query) {
        const detail = state.detail;
        if (!detail) return;
        const gen = ++replyRecipientGen;
        state.replySearching = true;
        updateReplySuggestionsOnly();
        const params = new URLSearchParams({ search: query, per_page: "20" });
        params.append("permissions[]", "send_messages");
        if (/^(course|group)_/.test(String(detail.context_code || ""))) params.set("context", detail.context_code);
        let results = null;
        try {
            results = await getJson(domain() + "/api/v1/search/recipients?" + params.toString());
        } catch (_) {
            try {
                results = await getJson(domain() + "/api/v1/conversations/find_recipients?" + params.toString());
            } catch (error) {
                if (gen !== replyRecipientGen) return;
                state.replySearching = false;
                state.replyResults = [];
                updateReplySuggestionsOnly();
                showToast((error && error.message) || t("mail_recipient_search_failed", "Couldn't search for recipients."), "error");
                return;
            }
        }
        if (gen !== replyRecipientGen) return;
        state.replyResults = (Array.isArray(results) ? results : [])
            .filter((result) => result && (result.type === "user" || result.full_name));
        state.replySearching = false;
        updateReplySuggestionsOnly();
    }

    function addReplyRecipient(result) {
        if (!result || result.id === undefined || result.id === null) return;
        if (!state.replyRecipients.some((recipient) => String(recipient.id) === String(result.id))) {
            state.replyRecipients.push(recipientFromPerson(result));
        }
        state.replyQuery = "";
        state.replyResults = [];
        state.replySearching = false;
        replyRecipientGen++;
        clearTimeout(replyRecipientTimer);
        renderReader();
        focusReplyToInput();
    }

    function focusReplyToInput() {
        requestAnimationFrame(() => {
            const input = root && root.querySelector("#cr-mail-reply-to");
            if (input) input.focus();
        });
    }

    function updateComposeAttachments() {
        const compose = state.compose;
        if (!root || !compose) return;
        const host = root.querySelector("#cr-mail-attachments");
        if (host) host.innerHTML = attachmentListHtml(compose);
        const uploading = compose.attachments.some((att) => att.status === "uploading");
        const send = root.querySelector('[data-action="compose-send"]');
        if (send) {
            send.disabled = compose.sending || uploading;
            const label = send.querySelector("span");
            if (label) label.textContent = compose.sending
                ? t("mail_sending", "Sending…")
                : uploading ? t("mail_uploading", "Uploading…") : t("mail_send", "Send");
        }
    }

    // The "To" placeholder promises the search scope; update it without rebuilding the dialog.
    function refreshComposeToPlaceholder() {
        if (!root || !state.compose) return;
        const input = root.querySelector("#cr-mail-to");
        if (!input) return;
        const scoped = /^(course|group)_/.test(String(state.compose.contextCode || ""));
        input.placeholder = scoped
            ? t("mail_to_placeholder_context", "Search people in this course or group")
            : state.compose.recipients.length
                ? t("mail_add_recipient_placeholder", "Add another recipient")
                : t("mail_to_placeholder", "Name, course, or group");
    }

    function renderCompose() {
        if (!root) return;
        const host = root.querySelector("#cr-mail-modal-host");
        if (!host) return;
        // Re-rendering replaces the inputs; remember which one the user was in so typing
        // survives a storage/context update (the course list landing mid-keystroke).
        const active = document.activeElement;
        const focusedId = active && root.contains(active) && active.id ? active.id : "";
        const caret = focusedId && typeof active.selectionStart === "number"
            ? [active.selectionStart, active.selectionEnd]
            : null;
        const compose = state.compose;
        if (!compose) {
            host.innerHTML = "";
            return;
        }
        const chips = compose.recipients.map((recipient, index) => recipientChipHtml(recipient, index)).join("");
        const attachments = attachmentListHtml(compose);
        const emptySuggestion = suggestionEmptyText(compose);
        const results = compose.results.length
            ? `<div class="cr-mail-suggest" id="cr-mail-suggest" role="listbox">${compose.results.map(suggestionItemHtml).join("")}</div>`
            : `<div class="cr-mail-suggest is-empty" id="cr-mail-suggest"${emptySuggestion ? "" : " hidden"}>${esc(emptySuggestion)}</div>`;
        const uploading = compose.attachments.some((att) => att.status === "uploading");
        const contextColor = courseColorForCode(compose.contextCode);
        const isForward = compose.mode === "forward";
        const dialogTitle = isForward ? t("mail_forward_message", "Forward message") : t("mail_new_message", "New message");
        const sendLabel = isForward ? t("mail_forward", "Forward") : t("mail_send", "Send");
        const scopedContext = /^(course|group)_/.test(String(compose.contextCode || ""));
        const toPlaceholder = scopedContext
            ? t("mail_to_placeholder_context", "Search people in this course or group")
            : compose.recipients.length
                ? t("mail_add_recipient_placeholder", "Add another recipient")
                : t("mail_to_placeholder", "Name, course, or group");
        const individual = compose.recipients.length > 1
            ? `<label class="cr-mail-checkbox cr-mail-individual-toggle">
                   <input type="checkbox" id="cr-mail-individual" ${compose.individual ? "checked" : ""}>
                   <span>${esc(t("mail_send_individual", "Send an individual message to each recipient"))}</span>
               </label>`
            : `<span class="cr-mail-checkbox-spacer"></span>`;

        host.innerHTML = `
            <div class="cr-mail-modal-backdrop" data-action="compose-backdrop">
                <div class="cr-mail-modal" role="dialog" aria-modal="true" aria-label="${esc(t("mail_new_message", "New message"))}">
                    <div class="cr-mail-modal-head">
                        <h2>${esc(dialogTitle)}</h2>
                        ${compose.confirmClose ? `
                            <div class="cr-mail-form-error cr-mail-discard cr-mail-discard-inline" role="alert">
                                <span>${esc(t("mail_discard_draft", "Discard this draft?"))}</span>
                                <span class="cr-mail-discard-buttons">
                                    <button type="button" class="cr-mail-btn" data-action="compose-keep">${esc(t("mail_keep_editing", "Keep editing"))}</button>
                                    <button type="button" class="cr-mail-btn cr-mail-btn-danger" data-action="compose-discard">${esc(t("mail_discard", "Discard"))}</button>
                                </span>
                            </div>` : ""}
                        <button type="button" class="cr-mail-icon-btn" data-action="compose-close" title="${esc(t("mail_close", "Close"))}" aria-label="${esc(t("mail_close", "Close"))}">${icon("close", 17)}</button>
                    </div>
                    ${isForward ? `
                        <div class="cr-mail-field cr-mail-locked-field">
                            <span class="cr-mail-field-label">${esc(t("mail_course_or_group", "Course or group"))}</span>
                            <div class="cr-mail-locked-value">
                                <span class="cr-mail-context-color-dot" aria-hidden="true"${contextColor ? ` style="--cr-mail-context-color:${esc(contextColor)}"` : ""}></span>
                                <span>${esc(compose.lockedContextName)}</span>
                            </div>
                        </div>` : `
                        <label class="cr-mail-field cr-mail-context-field">
                            <span class="cr-mail-field-label">${esc(t("mail_course_or_group", "Course or group"))}</span>
                            <div class="cr-mail-context-select-row">
                                <span class="cr-mail-context-color-dot" id="cr-mail-context-dot" aria-hidden="true"${contextColor ? ` style="--cr-mail-context-color:${esc(contextColor)}"` : ""}></span>
                                <select id="cr-mail-context" class="cr-mail-select">${composeContextOptions(compose.contextCode)}</select>
                            </div>
                        </label>`}
                    <!-- Everything between the header and the footer scrolls: on a short
                         screen the fixed sections (To / Subject / Message / Attachments)
                         used to overflow the modal, which is overflow:hidden, so the
                         attachments were clipped and overlapped the footer. -->
                    <div class="cr-mail-modal-body">
                    <div class="cr-mail-field cr-mail-to-field">
                        <span class="cr-mail-field-label">${esc(t("mail_to", "To"))}</span>
                        ${chips ? `<div class="cr-mail-recipient-chips">${chips}</div>` : ""}
                        <div class="cr-mail-recipient-search">
                            <input id="cr-mail-to" type="text" autocomplete="off" spellcheck="false" placeholder="${esc(toPlaceholder)}" value="${esc(compose.query)}">
                            ${results}
                        </div>
                    </div>
                    <label class="cr-mail-field cr-mail-subject-field">
                        <span class="cr-mail-field-label">${esc(t("mail_subject", "Subject"))}</span>
                        <input id="cr-mail-subject" type="text" autocomplete="off" placeholder="${esc(t("mail_subject_placeholder", "Subject"))}" value="${esc(compose.subject)}"${isForward ? " readonly" : ""}>
                    </label>
                    <label class="cr-mail-field cr-mail-body-field">
                        <span class="cr-mail-field-label">${esc(t("mail_message", "Message"))}</span>
                        <textarea id="cr-mail-body" rows="7" placeholder="${esc(t("mail_message_placeholder", "Write your message…"))}">${esc(compose.body)}</textarea>
                    </label>
                    ${isForward ? "" : `
                    <div class="cr-mail-field cr-mail-attachment-field">
                        <div class="cr-mail-attachment-head">
                            <span class="cr-mail-field-label">${esc(t("mail_attachments", "Attachments"))}</span>
                            <button type="button" class="cr-mail-attach-btn" id="cr-mail-attach-btn">
                                ${icon("paperclip", 14)}<span>${esc(t("mail_attach_files", "Attach files"))}</span>
                            </button>
                            <input type="file" id="cr-mail-file-input" multiple hidden>
                        </div>
                        <div class="cr-mail-attachment-list" id="cr-mail-attachments">${attachments}</div>
                    </div>`}
                    ${compose.error ? `<div class="cr-mail-form-error" role="alert">${esc(compose.error)}</div>` : ""}
                    </div>
                    <div class="cr-mail-modal-foot">
                        ${individual}
                        <div class="cr-mail-modal-buttons">
                            <button type="button" class="cr-mail-btn" data-action="compose-close">${esc(t("mail_cancel", "Cancel"))}</button>
                            <button type="button" class="cr-mail-btn cr-mail-btn-primary" data-action="compose-send" ${(compose.sending || uploading) ? "disabled" : ""}>${icon(isForward ? "forward" : "send", 15)}<span>${compose.sending ? esc(t("mail_sending", "Sending…")) : uploading ? esc(t("mail_uploading", "Uploading…")) : esc(sendLabel)}</span></button>
                        </div>
                    </div>
                </div>
            </div>`;
        fitCourseHints(host);
        bindCompose(host);
        if (focusedId) {
            const again = host.querySelector("#" + focusedId);
            if (again) {
                try {
                    again.focus({ preventScroll: true });
                    if (caret) again.setSelectionRange(caret[0], caret[1]);
                } catch (_) { /* not a text field */ }
            }
        }
    }

    function bindCompose(host) {
        const compose = state.compose;
        if (!compose) return;
        const input = host.querySelector("#cr-mail-to");
        if (input) {
            input.addEventListener("input", () => {
                compose.query = input.value;
                compose.searching = !!compose.query.trim();
                compose.results = [];
                updateSuggestionsOnly();
                clearTimeout(recipientTimer);
                if (!compose.query.trim()) {
                    compose.searching = false;
                    renderCompose();
                    focusComposeInput();
                    return;
                }
                recipientTimer = setTimeout(() => searchRecipients(compose.query), 260);
            });
            input.addEventListener("keydown", (event) => {
                if (event.key === "Enter") {
                    event.preventDefault();
                    if (compose.results.length) addRecipient(compose.results[0]);
                } else if (event.key === "Backspace" && !input.value && compose.recipients.length) {
                    compose.recipients.pop();
                    renderCompose();
                    focusComposeInput();
                }
            });
        }
        const context = host.querySelector("#cr-mail-context");
        if (context) {
            context.addEventListener("change", () => {
                if (context.value === compose.contextCode) return;
                compose.contextCode = context.value;
                compose.recipients = [];
                compose.query = "";
                compose.results = [];
                compose.searching = false;
                compose.error = "";
                renderCompose();
                focusComposeInput();
            });
        }
        const subject = host.querySelector("#cr-mail-subject");
        if (subject) subject.addEventListener("input", () => { compose.subject = subject.value; compose.confirmClose = false; });
        const body = host.querySelector("#cr-mail-body");
        if (body) {
            body.addEventListener("input", () => { compose.body = body.value; compose.confirmClose = false; });
            body.addEventListener("keydown", (event) => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    sendCompose();
                }
            });
        }
        const individual = host.querySelector("#cr-mail-individual");
        if (individual) individual.addEventListener("change", () => { compose.individual = individual.checked; });
        const attach = host.querySelector("#cr-mail-attach-btn");
        const fileInput = host.querySelector("#cr-mail-file-input");
        if (attach && fileInput) {
            attach.addEventListener("click", (event) => {
                event.preventDefault();
                fileInput.click();
            });
            fileInput.addEventListener("change", () => {
                const files = Array.from(fileInput.files || []);
                fileInput.value = "";
                files.forEach((file) => uploadComposeFile(file));
            });
        }
    }

    function updateSuggestionsOnly() {
        const container = root && root.querySelector("#cr-mail-suggest");
        if (!container) return;
        const compose = state.compose;
        if (!compose) return;
        if (!compose.results.length) {
            const text = suggestionEmptyText(compose);
            container.classList.add("is-empty");
            container.innerHTML = esc(text);
            container.hidden = !text;
            return;
        }
        container.hidden = false;
        container.classList.remove("is-empty");
        container.innerHTML = compose.results.map(suggestionItemHtml).join("");
        fitCourseHints(container);
        // Never leave the list scrolled to the bottom: the first matches must be
        // visible when a new query replaces a longer result set.
        container.scrollTop = 0;
    }

    async function searchRecipients(query) {
        const compose = state.compose;
        if (!compose) return;
        const gen = ++recipientGen;
        const params = new URLSearchParams({ search: query, per_page: "20" });
        params.append("permissions[]", "send_messages");
        if (/^(course|group)_/.test(String(compose.contextCode || ""))) params.set("context", compose.contextCode);
        let results = null;
        try {
            results = await getJson(domain() + "/api/v1/search/recipients?" + params.toString());
        } catch (_) {
            try {
                results = await getJson(domain() + "/api/v1/conversations/find_recipients?" + params.toString());
            } catch (error) {
                if (gen !== recipientGen || !state.compose) return;
                state.compose.searching = false;
                state.compose.results = [];
                state.compose.error = (error && error.message) || t("mail_recipient_search_failed", "Couldn't search for recipients.");
                renderCompose();
                focusComposeInput();
                return;
            }
        }
        if (gen !== recipientGen || !state.compose) return;
        state.compose.results = Array.isArray(results) ? results : [];
        state.compose.searching = false;
        state.compose.error = "";
        updateSuggestionsOnly();
    }

    function addRecipient(result) {
        const compose = state.compose;
        if (!compose || !result) return;
        const id = result.id;
        if (id === undefined || id === null) return;
        if (!compose.recipients.some((recipient) => String(recipient.id) === String(id))) {
            compose.recipients.push({
                id,
                name: personName(result) || result.name || String(id),
                avatar_url: result.avatar_url || "",
                pronouns: result.pronouns || "",
            });
        }
        compose.query = "";
        compose.results = [];
        compose.searching = false;
        compose.error = "";
        renderCompose();
        focusComposeInput();
    }

    async function conversationAttachmentsFolderId() {
        if (state.conversationFolderId !== undefined) return state.conversationFolderId;
        try {
            const folders = await getJson(domain() + "/api/v1/users/self/folders?per_page=100");
            const folder = (Array.isArray(folders) ? folders : []).find((item) =>
                /conversation attachments/i.test(String(item.name || item.full_name || "")));
            state.conversationFolderId = folder ? folder.id : null;
        } catch (_) {
            state.conversationFolderId = null;
        }
        return state.conversationFolderId;
    }

    async function findUploadedAttachment(folderId, file) {
        // The upload response normally gives us the file id through Location,
        // but that header is not always CORS-readable. Fall back to the folder
        // listing, polling briefly while Canvas finalizes the upload.
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                const url = folderId
                    ? domain() + "/api/v1/folders/" + encodeURIComponent(folderId) + "/files?per_page=100"
                    : domain() + "/api/v1/users/self/files?per_page=100&sort=created_at&order=desc";
                const files = await getJson(url);
                const stem = file.name.includes(".")
                    ? file.name.slice(0, file.name.lastIndexOf("."))
                    : file.name;
                const match = (Array.isArray(files) ? files : [])
                    .filter((item) => item
                        && Number(item.size) === Number(file.size)
                        && (item.display_name === file.name || String(item.display_name || "").startsWith(stem + " (")))
                    .sort((a, b) => Number(b.id) - Number(a.id))[0];
                if (match && match.id) return match;
            } catch (_) { /* retry */ }
            await new Promise((resolve) => setTimeout(resolve, 450));
        }
        return null;
    }

    async function uploadComposeFile(file) {
        const compose = state.compose;
        if (!compose) return;
        const entry = {
            key: Date.now() + "-" + Math.random().toString(36).slice(2),
            name: file.name,
            size: file.size,
            type: file.type || "",
            status: "uploading",
        };
        compose.attachments.push(entry);
        updateComposeAttachments();
        try {
            const folderId = await conversationAttachmentsFolderId();
            const preflight = new FormData();
            preflight.append("name", file.name);
            preflight.append("size", String(file.size));
            if (file.type) preflight.append("content_type", file.type);
            preflight.append("on_duplicate", "rename");
            if (folderId) preflight.append("parent_folder_id", String(folderId));
            else preflight.append("parent_folder_path", "conversation attachments");

            const preflightResponse = await pageFetch(domain() + "/api/v1/users/self/files", {
                method: "POST",
                headers: { accept: "application/json", "X-CSRF-Token": csrfToken() },
                body: preflight,
            });
            if (!preflightResponse.ok) throw new Error(await errorMessage(preflightResponse));
            const uploadInfo = await preflightResponse.json();
            if (!uploadInfo || !uploadInfo.upload_url) {
                throw new Error(t("mail_upload_failed", "Upload failed."));
            }

            const form = new FormData();
            Object.entries(uploadInfo.upload_params || {}).forEach(([key, value]) => form.append(key, String(value)));
            form.append("file", file, file.name);

            const uploadUrl = new URL(uploadInfo.upload_url, location.href);
            const sameOrigin = uploadUrl.origin === location.origin;
            const uploadResponse = await fetch(uploadUrl.href, {
                method: "POST",
                body: form,
                credentials: sameOrigin ? "include" : "omit",
                headers: sameOrigin ? { "X-CSRF-Token": csrfToken() } : undefined,
            });

            let uploaded = null;
            const finishAt = uploadResponse.headers.get("Location");
            if (uploadResponse.status >= 300 && uploadResponse.status < 400 && finishAt) {
                const confirm = await pageFetch(new URL(finishAt, domain()).href, { headers: { accept: "application/json" } });
                if (confirm.ok) uploaded = await confirm.json().catch(() => null);
            } else if (uploadResponse.status === 201) {
                if (finishAt) {
                    const confirm = await pageFetch(new URL(finishAt, domain()).href, { headers: { accept: "application/json" } });
                    if (confirm.ok) uploaded = await confirm.json().catch(() => null);
                }
                if (!uploaded) uploaded = await uploadResponse.json().catch(() => null);
            } else if (!uploadResponse.ok) {
                throw new Error(await errorMessage(uploadResponse));
            }
            if (!uploaded || !uploaded.id) uploaded = await findUploadedAttachment(folderId, file);
            if (!uploaded || !uploaded.id) throw new Error(t("mail_upload_failed", "Upload failed."));

            entry.id = uploaded.id;
            entry.name = uploaded.display_name || entry.name;
            entry.size = uploaded.size || entry.size;
            entry.url = uploaded.url || "";
            entry.status = "done";
        } catch (error) {
            entry.status = "error";
            entry.error = (error && error.message) || t("mail_upload_failed", "Upload failed.");
        } finally {
            updateComposeAttachments();
        }
    }

    async function sendCompose() {
        const compose = state.compose;
        if (!compose || compose.sending) return;
        if (!compose.recipients.length) {
            compose.error = t("mail_need_recipient", "Add at least one recipient.");
            renderCompose();
            focusComposeInput();
            return;
        }
        if (!compose.body.trim()) {
            compose.error = t("mail_need_body", "Write a message before sending.");
            renderCompose();
            return;
        }
        if (compose.attachments.some((att) => att.status === "uploading")) {
            compose.error = t("mail_wait_uploads", "Wait for the attachments to finish uploading.");
            renderCompose();
            return;
        }
        if (compose.attachments.some((att) => att.status === "error")) {
            compose.error = t("mail_fix_upload", "Remove the failed attachment or try uploading it again.");
            renderCompose();
            return;
        }
        compose.sending = true;
        compose.error = "";
        const isForward = compose.mode === "forward";
        renderCompose();
        const pairs = [];
        compose.recipients.forEach((recipient) => pairs.push(["recipients[]", recipient.id]));
        pairs.push(["subject", compose.subject.trim()]);
        pairs.push(["body", textToHtml(compose.body)]);
        const hasContextRecipient = compose.recipients
            .some((recipient) => /^(course|group)_/.test(String(recipient.id)));
        if (compose.recipients.length > 1) {
            if (compose.individual) {
                // Canvas' "Send an individual message to each recipient" mode.
                pairs.push(["group_conversation", "false"]);
                pairs.push(["bulk_message", "true"]);
            } else {
                pairs.push(["group_conversation", "true"]);
                if (hasContextRecipient) pairs.push(["bulk_message", "true"]);
            }
        }
        const contextCode = /^(course|group)_/.test(String(compose.contextCode || "")) ? compose.contextCode : "";
        if (contextCode) pairs.push(["context_code", contextCode]);
        compose.attachments.forEach((att) => {
            if (att.status === "done" && att.id) pairs.push(["attachment_ids[]", att.id]);
        });
        try {
            let result;
            let sentAsDirect = false;
            try {
                result = await postForm("/api/v1/conversations", pairs);
            } catch (error) {
                // Posting *in* a course/group needs permission on it, which students usually do
                // not have - the compose shows the course, so retry the same message as a direct
                // message instead of losing it. Only for a server refusal (a broken connection
                // must not be retried, or the message could go out twice).
                const refused = error && error.status >= 400 && error.status < 500;
                if (!contextCode || !refused) throw error;
                result = await postForm("/api/v1/conversations", pairs.filter(([key]) => key !== "context_code"));
                sentAsDirect = true;
            }
            const created = Array.isArray(result) ? result[0] : result;
            const quick = !!quickRoot;
            const doneText = sentAsDirect
                ? t("mail_sent_direct", "Message sent as a direct message - Canvas did not allow it in that course.")
                : isForward ? t("mail_forwarded", "Message forwarded") : t("mail_sent", "Message sent");
            state.compose = null;
            recipientGen++;
            clearTimeout(recipientTimer);
            renderCompose();
            loadUnreadCount();
            if (quick) {
                // A quick compose has no inbox behind it: nothing to refresh or open, and the
                // overlay has to leave with the dialog.
                closeQuickCompose();
                showPageToast(doneText, sentAsDirect ? "error" : "");
                return;
            }
            showToast(doneText);
            state.folder = "inbox";
            state.search = "";
            state.context = "";
            const searchEl = root && root.querySelector("#cr-mail-search");
            if (searchEl) searchEl.value = "";
            loadFolder("inbox", { silent: true, keepFilters: true });
            if (created && created.id) openConversationById(created.id, true);
        } catch (error) {
            const message = (error && error.message) || t("mail_action_failed", "That didn't work. Try again.");
            if (state.compose) {
                state.compose.sending = false;
                state.compose.error = message;
                renderCompose();
            }
            // The user may have closed the window while the request was in
            // flight; the failure still has to be visible.
            showToast(message, "error");
        }
    }

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------
    function onClick(event) {
        const target = event.target.closest("[data-action]");
        if (!target || !root || !root.contains(target)) return;
        const action = target.dataset.action;
        if (state.railOpen && !target.closest(".cr-mail-rail") && action !== "toggle-rail") {
            state.railOpen = false;
            root.classList.remove("cr-mail-rail-open");
        }
        switch (action) {
            case "compose":
                event.preventDefault();
                openCompose();
                break;
            case "compose-close":
                event.preventDefault();
                closeCompose();
                break;
            case "compose-keep":
                event.preventDefault();
                if (state.compose) {
                    state.compose.confirmClose = false;
                    renderCompose();
                }
                break;
            case "compose-discard":
                event.preventDefault();
                state.compose = null;
                recipientGen++;
                clearTimeout(recipientTimer);
                renderCompose();
                // Quick compose is only the dialog: it has to leave with it.
                closeQuickCompose();
                break;
            case "compose-backdrop":
                if (event.target !== target) return;
                closeCompose();
                break;
            case "compose-send":
                event.preventDefault();
                sendCompose();
                break;
            case "add-recipient": {
                event.preventDefault();
                const compose = state.compose;
                const index = Number(target.dataset.index);
                if (compose && compose.results[index]) addRecipient(compose.results[index]);
                break;
            }
            case "remove-recipient": {
                event.preventDefault();
                const compose = state.compose;
                const index = Number(target.dataset.index);
                if (compose && compose.recipients[index]) {
                    compose.recipients.splice(index, 1);
                    renderCompose();
                    focusComposeInput();
                }
                break;
            }
            case "add-reply-recipient": {
                event.preventDefault();
                const index = Number(target.dataset.index);
                if (state.replyResults[index]) addReplyRecipient(state.replyResults[index]);
                break;
            }
            case "remove-reply-recipient": {
                event.preventDefault();
                const index = Number(target.dataset.index);
                if (state.replyRecipients[index]) {
                    state.replyRecipients.splice(index, 1);
                    renderReader();
                    focusReplyToInput();
                }
                break;
            }
            case "remove-attachment": {
                event.preventDefault();
                const compose = state.compose;
                const index = Number(target.dataset.index);
                if (compose && compose.attachments[index]) {
                    compose.attachments.splice(index, 1);
                    updateComposeAttachments();
                }
                break;
            }
            case "refresh":
                event.preventDefault();
                refreshCurrentFolder();
                break;
            case "toggle-rail":
                event.preventDefault();
                state.railOpen = !state.railOpen;
                root.classList.toggle("cr-mail-rail-open", state.railOpen);
                break;
            case "folder": {
                event.preventDefault();
                const folder = target.dataset.folder;
                state.mobileReader = false;
                state.railOpen = false;
                if (root) root.classList.remove("cr-mail-rail-open");
                if (folder && folder !== state.folder) {
                    state.listRenderLimit = LIST_INITIAL_RENDER;
                    loadFolder(folder);
                }
                else {
                    renderAll();
                }
                break;
            }
            case "context": {
                event.preventDefault();
                const context = target.dataset.context || "";
                state.context = state.context === context ? "" : context;
                state.mobileReader = false;
                state.railOpen = false;
                if (root) root.classList.remove("cr-mail-rail-open");
                renderRail();
                renderList();
                break;
            }
            case "open":
                event.preventDefault();
                openConversationById(target.dataset.id, true);
                break;
            case "star":
                event.preventDefault();
                event.stopPropagation();
                toggleStar(target.dataset.id);
                break;
            case "forward": {
                event.preventDefault();
                const conv = detailFor(target.dataset.id) || state.detail;
                if (conv) openForward(conv);
                break;
            }
            case "show-quoted": {
                event.preventDefault();
                const quoted = target.parentElement && target.parentElement.querySelector(".cr-mail-quoted");
                if (quoted) {
                    quoted.hidden = !quoted.hidden;
                    target.textContent = quoted.hidden
                        ? t("mail_show_quoted", "Show quoted text")
                        : t("mail_hide_quoted", "Hide quoted text");
                }
                break;
            }
            case "toggle-read":
                event.preventDefault();
                toggleRead(target.dataset.id);
                break;
            case "archive": {
                event.preventDefault();
                const conv = detailFor(target.dataset.id) || rowFor(target.dataset.id);
                if (conv) setWorkflow(target.dataset.id, isArchived(conv) ? "read" : "archived");
                break;
            }
            case "delete": {
                event.preventDefault();
                const id = Number(target.dataset.id);
                state.confirmDelete = id;
                renderReader();
                setTimeout(() => {
                    if (state.confirmDelete === id) {
                        state.confirmDelete = null;
                        renderReader();
                    }
                }, 6000);
                break;
            }
            case "delete-confirm":
                event.preventDefault();
                deleteConversation(target.dataset.id);
                break;
            case "delete-cancel":
                event.preventDefault();
                state.confirmDelete = null;
                renderReader();
                break;
            case "retry-detail":
                event.preventDefault();
                if (state.openId) openConversationById(state.openId, true);
                break;
            case "back-to-list":
                event.preventDefault();
                state.mobileReader = false;
                if (root) root.classList.remove("cr-mail-mobile-reader");
                renderList();
                break;
            default:
                break;
        }
    }

    function onInput(event) {
        if (event.target && event.target.id === "cr-mail-search") {
            const next = event.target.value;
            const changed = next !== state.search;
            state.search = next;
            clearTimeout(listSearchTimer);
            listSearchTimer = setTimeout(() => {
                // A new query starts the progressive render over from the top.
                if (changed) state.listRenderLimit = LIST_INITIAL_RENDER;
                const listEl = root && root.querySelector("#cr-mail-list");
                const scrollTop = changed ? 0 : (listEl ? listEl.scrollTop : 0);
                renderList();
                if (listEl) listEl.scrollTop = scrollTop;
                // Bodies are not in the list payload: top the index up and repaint when
                // new text lands, so a keyword from deeper in a thread shows up.
                if (state.search.trim()) prefetchBodiesForSearch();
                // Clearing or editing the query has to re-mark the open thread too,
                // otherwise the old highlights stay on words that no longer match.
                const openThread = root && root.querySelector("#cr-mail-thread");
                if (openThread) highlightSearchHits(openThread);
            }, 90);
        }
    }

    function focusReplyBox() {
        const textarea = root && root.querySelector("#cr-mail-reply-text");
        if (textarea) {
            textarea.focus();
            textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        }
    }

    function focusSearchBox() {
        const input = root && root.querySelector("#cr-mail-search");
        if (input) {
            input.focus();
            input.select();
        }
    }

    function moveSelection(delta) {
        const visible = visibleConversations();
        if (!visible.length) return;
        let index = visible.findIndex((conv) => Number(conv.id) === Number(state.openId));
        if (index < 0) index = delta > 0 ? -1 : visible.length;
        index = Math.max(0, Math.min(visible.length - 1, index + delta));
        const conv = visible[index];
        if (!conv) return;
        // Keyboard movement can walk past the rows that are rendered so far.
        if (index + 1 > state.listRenderLimit) {
            state.listRenderLimit = Math.min(visible.length, index + 1);
            renderList();
        }
        openConversationById(conv.id, true);
        requestAnimationFrame(() => {
            const row = root && root.querySelector('.cr-mail-row[data-id="' + conv.id + '"]');
            if (row && row.scrollIntoView) row.scrollIntoView({ block: "nearest" });
        });
    }

    function onKeydown(event) {
        if (!mounted || !root) return;
        const target = event.target;
        const focused = document.activeElement;
        const pageLevelFocus = !focused || focused === document.body || focused === document.documentElement;
        // The native/Better Sidebar stays interactive; let its own keyboard
        // shortcuts work when one of its controls has focus.
        if (!root.contains(target) && !pageLevelFocus) return;
        const tag = (target && target.tagName ? target.tagName : "").toLowerCase();
        const typing = tag === "input" || tag === "textarea" || tag === "select" || (target && target.isContentEditable);
        if (event.key === "Escape") {
            if (state.compose) {
                event.preventDefault();
                closeCompose();
                return;
            }
            if (state.search && target && target.id === "cr-mail-search") {
                event.preventDefault();
                state.search = "";
                if (target.value !== undefined) target.value = "";
                renderList();
                return;
            }
            if (state.mobileReader) {
                event.preventDefault();
                state.mobileReader = false;
                if (root) root.classList.remove("cr-mail-mobile-reader");
                renderReader();
                return;
            }
            if (state.search && !typing) {
                event.preventDefault();
                state.search = "";
                const input = root && root.querySelector("#cr-mail-search");
                if (input) input.value = "";
                renderList();
                return;
            }
            if (typing) return;
        }
        if (typing) return;
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (state.compose) return;
        if (event.key === "/") {
            event.preventDefault();
            focusSearchBox();
        } else if (event.key === "c" || event.key === "C") {
            event.preventDefault();
            openCompose();
        } else if ((event.key === "r" || event.key === "R") && state.openId) {
            event.preventDefault();
            focusReplyBox();
        } else if (event.key === "j" || event.key === "ArrowDown") {
            event.preventDefault();
            moveSelection(1);
        } else if (event.key === "k" || event.key === "ArrowUp") {
            event.preventDefault();
            moveSelection(-1);
        } else if ((event.key === "Enter" || event.key === " ") && target && target.closest && target.closest('[data-action="open"]')) {
            event.preventDefault();
            target.closest('[data-action="open"]').click();
        }
    }

    function bindRootEvents(el) {
        el.addEventListener("click", onClick);
        el.addEventListener("input", onInput);
        // A broken Canvas avatar should fall back to initials instead of a
        // broken-image glyph; the image is replaced in place.
        el.addEventListener("error", (event) => {
            const img = event.target;
            if (!img || img.tagName !== "IMG") return;
            const host = img.closest(".cr-mail-avatar");
            if (!host) return;
            host.textContent = host.dataset.initials || "?";
        }, true);
    }

    // ---------------------------------------------------------------------
    // Boot: storage flag, navigation, mount guard
    // ---------------------------------------------------------------------
    function watchNavigation() {
        // Only react when the conversation id in the URL actually changes. The
        // reader itself does not rewrite the URL, so comparing against the open
        // id would make this interval drag the user back to a stale deep link.
        let lastUrlId = idFromLocation();
        const updateFromUrl = () => {
            syncMountState();
            const deepId = idFromLocation();
            if (deepId === lastUrlId) return;
            lastUrlId = deepId;
            if (mounted && deepId) openConversationById(deepId, true);
        };
        ["pushState", "replaceState"].forEach((method) => {
            const original = history[method];
            if (typeof original !== "function") return;
            history[method] = function (...args) {
                const result = original.apply(this, args);
                setTimeout(updateFromUrl, 0);
                return result;
            };
        });
        window.addEventListener("popstate", () => setTimeout(updateFromUrl, 0));
        // Canvas sometimes swaps routes without either hook (and may wipe body
        // children); this cheap guard puts the overlay back if it is ever lost.
        setInterval(() => {
            if (!enabled) return;
            if (isConversationsPath()) {
                if (!mounted || !root || !document.body.contains(root)) {
                    mounted = false;
                    syncMountState();
                } else {
                    ensureGeometryWatch();
                    positionMailOverContent();
                    copyContentSurface();
                    const deepId = idFromLocation();
                    if (deepId !== lastUrlId) {
                        lastUrlId = deepId;
                        if (deepId) openConversationById(deepId, true);
                    }
                }
            } else if (mounted) {
                unmount();
            }
        }, 1200);
    }

    function readFlag() {
        try {
            chrome.storage.sync.get([STORAGE_KEY, "canvas_mail_active_contexts", "canvas_mail_course_colors", "cr_anim_entrance", "cr_anim_stagger", "hide_personal_details", "anon_fake_mail", "anon_mail_count", "anon_mail_courses", "anon_grade_seed", "mail_opacity", "mail_blur"], (sync) => {
                if (chrome.runtime.lastError) return;
                enabled = !!(sync && sync[STORAGE_KEY] === true);
                readMailGlass(sync);
                readFakeMailSettings(sync);
                state.activeContextsOnly = !sync || sync.canvas_mail_active_contexts !== false;
                state.showCourseColors = !sync || sync.canvas_mail_course_colors !== false;
                state.animEntrance = !!sync && sync.cr_anim_entrance === true;
                state.animStagger = !!sync && sync.cr_anim_stagger === true;
                state.animIn = state.animEntrance || state.animStagger;
                if (!enabled) document.documentElement.classList.remove("cr-mail-pending");
                if (enabled && isConversationsPath()) {
                    // Hide the native content column as soon as the flag is known,
                    // before Canvas paints its inbox. If this turns out not to be a
                    // Canvas page, unhide as soon as the DOM is available.
                    document.documentElement.classList.add("cr-mail-pending");
                    const verifyCanvas = () => {
                        if (document.body && !looksLikeCanvasPage()) {
                            document.documentElement.classList.remove("cr-mail-pending");
                        }
                    };
                    if (document.readyState === "loading") {
                        document.addEventListener("DOMContentLoaded", verifyCanvas, { once: true });
                    } else {
                        setTimeout(verifyCanvas, 0);
                    }
                    // Hard fail-safe: never leave the native page hidden forever.
                    setTimeout(() => {
                        if (!mounted) document.documentElement.classList.remove("cr-mail-pending");
                    }, 4000);
                }
                syncMountState();
            });
        } catch (_) { /* extension context gone */ }
    }

    const MAIL_SURFACE_KEYS = [
        "customBackgroundLink", "customBackgroundColor", "customBackgroundColorTransparent",
        "customBackgroundDaily", "customBackgroundNasaDaily", "bg_opacity", "bg_blur",
        "fitImageToScreen", "better_sidebar", "full_width", "hide_sidebar",
    ];

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "sync") return;
        // "Hide personal details" / fake-mail settings: refresh what is on screen so the inbox
        // flips between real and generated mail immediately.
        if (["hide_personal_details", "anon_fake_mail", "anon_mail_count", "anon_mail_courses", "anon_grade_seed"].some((key) => key in changes)) {
            try {
                chrome.storage.sync.get(["hide_personal_details", "anon_fake_mail", "anon_mail_count", "anon_mail_courses", "anon_grade_seed"], (sync) => {
                    if (chrome.runtime.lastError) return;
                    readFakeMailSettings(sync);
                    if (!mounted) return;
                    loadUnreadCount();
                    loadFolder(state.folder, { silent: false, keepFilters: true });
                    if (state.openId) openConversationById(state.openId, true);
                });
            } catch (_) { /* extension context gone */ }
        }
        if (changes.canvas_mail_active_contexts) {
            state.activeContextsOnly = changes.canvas_mail_active_contexts.newValue !== false;
            if (mounted) {
                renderRail();
                if (state.activeContextsOnly) loadActiveContexts();
            }
        }
        if (changes.cr_anim_entrance || changes.cr_anim_stagger) {
            if (changes.cr_anim_entrance) state.animEntrance = changes.cr_anim_entrance.newValue === true;
            if (changes.cr_anim_stagger) state.animStagger = changes.cr_anim_stagger.newValue === true;
            state.animIn = state.animEntrance || state.animStagger;
            if (mounted) applyMailAnimation();
        }
        if (changes.canvas_mail_course_colors) {
            state.showCourseColors = changes.canvas_mail_course_colors.newValue !== false;
            if (mounted) {
                renderRail();
                updateComposeContextOptions();
                renderReader();
            }
        }
        if (changes.dark_mode || changes.dark_preset || changes.device_dark) {
            applyAccentInk();
            scheduleMailChromeRefresh();
        }
        if (MAIL_SURFACE_KEYS.some((key) => changes[key])) scheduleMailChromeRefresh();
        if (changes.mail_opacity || changes.mail_blur) {
            readMailGlass({
                mail_opacity: changes.mail_opacity ? changes.mail_opacity.newValue : state.mailOpacity,
                mail_blur: changes.mail_blur ? changes.mail_blur.newValue : state.mailBlur,
            });
            scheduleMailChromeRefresh();
        }
        if (!changes[STORAGE_KEY]) return;
        enabled = changes[STORAGE_KEY].newValue === true;
        if (!enabled) {
            unmount();
            return;
        }
        syncMountState();
    });

    // Hide the native inbox immediately on /conversations; the feature flag is
    // read a few milliseconds later. If Canvas Mail is off, readFlag unhides it.
    if (isConversationsPath() && document.documentElement) {
        if (!document.getElementById("canvasrefined-mail-pending-style")) {
            const pendingStyle = document.createElement("style");
            pendingStyle.id = "canvasrefined-mail-pending-style";
            pendingStyle.textContent = "html.cr-mail-pending #content{visibility:hidden!important;opacity:0!important;}";
            (document.head || document.documentElement).appendChild(pendingStyle);
        }
        document.documentElement.classList.add("cr-mail-pending");
        setTimeout(() => {
            if (!mounted) document.documentElement.classList.remove("cr-mail-pending");
        }, 4000);
    }
    try { window.__crCanvasMailClearCache = clearMailCache; } catch (_) { /* no window */ }
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes.canvas_mail_cache_cleared) clearMailCache();
    });
    watchNavigation();
    try {
        window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyAccentInk);
    } catch (_) { /* older browsers use addListener, not needed for correctness */ }
    readFlag();
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", () => { if (enabled) syncMountState(); }, { once: true });
    }
})();

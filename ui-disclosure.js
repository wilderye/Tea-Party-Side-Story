const active = new Map();

function getDocument(node) {
    return node?.ownerDocument ?? globalThis.document ?? null;
}

function detach(doc, state) {
    if (!state.attached) return;
    doc.removeEventListener('pointerdown', state.onPointerDown, true);
    doc.removeEventListener('focusin', state.onFocusIn, true);
    doc.removeEventListener('keydown', state.onKeyDown, true);
    state.attached = false;
    active.delete(doc);
}

function prune(doc, state) {
    for (const entry of [...state.entries]) {
        if (!entry.details.isConnected || !entry.details.open) state.entries.delete(entry);
    }
    if (!state.entries.size) detach(doc, state);
}

function getDocState(doc) {
    let state = active.get(doc);
    if (state) return state;
    const entries = new Set();
    const closeEntry = (entry, restoreFocus) => {
        if (entry.details.open) entry.details.open = false;
        entries.delete(entry);
        entry.summary?.setAttribute('aria-expanded', 'false');
        if (restoreFocus && entry.summary?.isConnected) entry.summary.focus({ preventScroll: true });
    };
    state = {
        entries,
        attached: false,
        onPointerDown(event) {
            prune(doc, state);
            const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
            for (const entry of [...entries]) {
                const inside = path.length ? path.includes(entry.details) : entry.details.contains(event.target);
                if (!inside) closeEntry(entry, false);
            }
            if (!entries.size) detach(doc, state);
        },
        onFocusIn(event) {
            prune(doc, state);
            const target = event.target;
            for (const entry of [...entries]) {
                if (target instanceof Node && !entry.details.contains(target)) closeEntry(entry, false);
            }
            if (!entries.size) detach(doc, state);
        },
        onKeyDown(event) {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            prune(doc, state);
            const targetDialog = event.target instanceof Element ? event.target.closest('dialog') : null;
            for (const entry of [...entries].reverse()) {
                if (targetDialog && targetDialog !== entry.details.closest('dialog')) continue;
                event.preventDefault();
                event.stopPropagation();
                closeEntry(entry, entry.restoreFocus);
                break;
            }
            if (!entries.size) detach(doc, state);
        },
    };
    active.set(doc, state);
    return state;
}

export function attachDisclosure(details, { summary = details.querySelector(':scope > summary'), restoreFocus = true } = {}) {
    const entry = { details, summary, restoreFocus };
    let currentDoc = null;

    function removeEntry() {
        if (!currentDoc) return;
        const state = active.get(currentDoc);
        if (state) {
            state.entries.delete(entry);
            if (!state.entries.size) detach(currentDoc, state);
        }
        currentDoc = null;
    }

    function sync() {
        const isOpen = Boolean(details.open);
        summary?.setAttribute('aria-expanded', String(isOpen));
        if (isOpen && details.isConnected) {
            const doc = getDocument(details);
            if (!doc) return;
            if (currentDoc && currentDoc !== doc) removeEntry();
            currentDoc = doc;
            const state = getDocState(doc);
            state.entries.add(entry);
            if (!state.attached) {
                doc.addEventListener('pointerdown', state.onPointerDown, true);
                doc.addEventListener('focusin', state.onFocusIn, true);
                doc.addEventListener('keydown', state.onKeyDown, true);
                state.attached = true;
            }
        } else {
            removeEntry();
        }
    }

    function close({ focusSummary = false } = {}) {
        if (details.open) details.open = false;
        sync();
        if (focusSummary && summary?.isConnected) summary.focus({ preventScroll: true });
    }

    details.addEventListener('toggle', sync);
    sync();

    return {
        sync,
        close,
        dispose() {
            details.removeEventListener('toggle', sync);
            removeEntry();
        },
    };
}

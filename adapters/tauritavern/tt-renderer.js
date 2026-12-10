import { scopeProseAnimations } from '../../play-prose-style.js';

const MESSAGE_TAG_QUOTES = /<([^>]*?"[^"]*?)>/g;
const MESSAGE_QUOTES = /<style[\s\S]*?<\/style>|```[\s\S]*?```|~~~[\s\S]*?~~~|``[\s\S]*?``|`[^`\n]+`|("[^"\n]+")|(“[^”\n]+”)|(«[^»\n]+»)|(「[^」\n]+」)|(『[^』\n]+』)|(＂[^＂\n]+＂)/g;
const PSEUDO_FUNCTION_NAMES = new Set(['has', 'not', 'where', 'is', 'matches', 'any']);
const MEDIA_TAGS = new Set(['AUDIO', 'VIDEO', 'SOURCE', 'TRACK', 'EMBED', 'OBJECT', 'IMG']);

let patchedShowdown = false;

export function isExemptCustomClass(className) {
    return className.startsWith('fa-')
        || className.startsWith('note-')
        || className === 'monospace'
        || className.startsWith('custom-');
}

export function isExternalMediaUrl(rawUrl, origin = globalThis.location?.origin ?? '') {
    const trimmed = String(rawUrl ?? '').trim();
    if (!trimmed) return false;
    if (!trimmed.includes('://') && !trimmed.startsWith('//')) return false;
    try {
        const base = origin && origin !== 'null' ? origin : 'http://localhost';
        const parsed = new URL(trimmed, base);
        if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return false;
        if (!origin || origin === 'null') return true;
        if (parsed.origin !== 'null') return parsed.origin !== origin;
        const originUrl = new URL(origin);
        return parsed.protocol !== originUrl.protocol || !parsed.host || parsed.host !== originUrl.host;
    } catch {
        return true;
    }
}

function unescapeCss(text) {
    return String(text ?? '').replace(/\\([0-9a-fA-F]{1,6}\s?|.)/g, (_, seq) => {
        if (/^[0-9a-fA-F]/.test(seq)) {
            const code = parseInt(seq.trim(), 16);
            if (code > 0 && code <= 0x10FFFF) {
                try { return String.fromCodePoint(code); } catch { return ''; }
            }
            return '';
        }
        return seq;
    });
}

function splitTopLevelCss(text, delimiter) {
    const parts = [];
    let depth = 0;
    let quote = '';
    let start = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === '\\') { i++; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '(' || ch === '[') depth++;
        else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
        else if (ch === delimiter && depth === 0) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}

export function hasExternalCssUrl(value, origin = globalThis.location?.origin ?? '') {
    const raw = String(value ?? '');
    if (!raw) return false;
    const candidates = raw.includes('\\') ? [raw, unescapeCss(raw)] : [raw];
    for (const text of candidates) {
        const urlPattern = /url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)]*))\s*\)/gi;
        let match;
        while ((match = urlPattern.exec(text)) !== null) {
            const target = unescapeCss(match[1] ?? match[2] ?? match[3] ?? '').trim();
            if (isExternalMediaUrl(target, origin)) return true;
        }
        const stringPattern = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g;
        while ((match = stringPattern.exec(text)) !== null) {
            const target = unescapeCss(match[1] ?? match[2] ?? '').trim();
            if (isExternalMediaUrl(target, origin)) return true;
        }
        const unquotedUrlPattern = /(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s)"';,]+/gi;
        while ((match = unquotedUrlPattern.exec(text)) !== null) {
            if (isExternalMediaUrl(match[0], origin)) return true;
        }
    }
    return false;
}

export function stripExternalInlineStyle(styleValue, origin = globalThis.location?.origin ?? '') {
    const text = String(styleValue ?? '');
    if (!text) return '';
    const kept = [];
    for (const part of splitTopLevelCss(text, ';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        if (hasExternalCssUrl(trimmed, origin)) continue;
        kept.push(trimmed);
    }
    return kept.join('; ');
}

function prefixClassTokensInSimple(segment) {
    let out = '';
    let quote = '';
    let bracket = 0;
    for (let i = 0; i < segment.length; i++) {
        const ch = segment[i];
        if (quote) {
            out += ch;
            if (ch === '\\' && i + 1 < segment.length) out += segment[++i];
            else if (ch === quote) quote = '';
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            out += ch;
            continue;
        }
        if (ch === '[') { bracket++; out += ch; continue; }
        if (ch === ']') { bracket = Math.max(0, bracket - 1); out += ch; continue; }
        if (bracket === 0 && ch === '.') {
            const match = /^[\w-]+/.exec(segment.slice(i + 1));
            if (match) {
                const className = match[0];
                out += isExemptCustomClass(className) ? `.${className}` : `.custom-${className}`;
                i += className.length;
                continue;
            }
        }
        out += ch;
    }
    return out;
}

function findNextTopLevelColon(selector, fromIndex) {
    let quote = '';
    let bracket = 0;
    for (let i = fromIndex; i < selector.length; i++) {
        const ch = selector[i];
        if (quote) {
            if (ch === '\\') { i++; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '[') { bracket++; continue; }
        if (ch === ']') { bracket = Math.max(0, bracket - 1); continue; }
        if (ch === ':' && bracket === 0) return i;
    }
    return selector.length;
}

function findMatchingParen(selector, openPos) {
    let depth = 0;
    let quote = '';
    for (let i = openPos; i < selector.length; i++) {
        const ch = selector[i];
        if (quote) {
            if (ch === '\\') { i++; continue; }
            if (ch === quote) quote = '';
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return selector.length;
}

export function rewriteScopedSelector(selector) {
    let result = '';
    let index = 0;
    while (index < selector.length) {
        if (selector[index] === ':') {
            const rest = selector.slice(index + 1);
            const nameMatch = /^([a-zA-Z-]+)\(/.exec(rest);
            if (nameMatch && PSEUDO_FUNCTION_NAMES.has(nameMatch[1].toLowerCase())) {
                const name = nameMatch[1];
                const openPos = index + 1 + name.length;
                const end = findMatchingParen(selector, openPos);
                if (end < selector.length && selector[end] === ')') {
                    const inner = selector.slice(openPos + 1, end);
                    const rewrittenInner = splitTopLevelCss(inner, ',').map(item => rewriteScopedSelector(item)).join(',');
                    result += `:${name}(${rewrittenInner})`;
                    index = end + 1;
                    continue;
                }
            }
        }
        const nextColon = findNextTopLevelColon(selector, index + 1);
        const chunk = selector.slice(index, nextColon);
        result += prefixClassTokensInSimple(chunk);
        index = nextColon;
    }
    return result;
}

export function decodeTtStyleContent(encodedCss, { css, prefix, mediaAllowed, origin }) {
    const cleaned = decodeURIComponent(encodedCss).replaceAll(/<br\/>/g, '');
    const ast = css.parse(cleaned);
    function walk(ruleSet) {
        if (!ruleSet) return;
        if (Array.isArray(ruleSet.selectors)) {
            ruleSet.selectors = ruleSet.selectors
                .filter(Boolean)
                .map(selector => `${prefix}${rewriteScopedSelector(selector)}`);
        }
        if (!mediaAllowed && Array.isArray(ruleSet.declarations)) {
            ruleSet.declarations = ruleSet.declarations.filter(declaration => {
                const value = String(declaration?.value ?? '');
                return !hasExternalCssUrl(value, origin);
            });
        }
        if (Array.isArray(ruleSet.rules)) {
            ruleSet.rules = ruleSet.rules.filter(rule => rule.type !== 'import');
            for (const child of ruleSet.rules) walk(child);
        }
    }
    if (ast?.stylesheet) walk(ast.stylesheet);
    return css.stringify(ast).replace(/<\//g, '<\\/');
}

function createLocalExclusionExtension(escapeStrings, escapeRegex) {
    const items = String(escapeStrings ?? '')
        .split(',')
        .map(item => item.trim())
        .filter(item => item.length > 0 && !/{{|}}|<%|%>/.test(item));
    if (!items.length) return [];
    const escaped = items.map(item => escapeRegex(item));
    return [{
        type: 'lang',
        regex: new RegExp(`(${escaped.join('|')})`, 'g'),
        replace: match => `\\${match}`,
    }];
}

export function createTtRenderer({
    libs,
    chats,
    power,
    utils,
    showdownExtras,
    diagnostics,
    win = globalThis.window,
}) {
    if (!patchedShowdown && typeof showdownExtras?.addShowdownPatch === 'function') {
        try {
            showdownExtras.addShowdownPatch(libs.showdown);
            patchedShowdown = true;
        } catch (error) {
            diagnostics?.warn('初始化 Showdown 补丁', error);
        }
    }

    const purifier = libs.DOMPurify(win);
    let mediaAllowed = true;
    let currentOrigin = win?.location?.origin ?? '';
    let converter = null;
    let exclusionKey = null;
    let failed = false;
    let highlightSeq = 0;

    purifier.addHook('afterSanitizeAttributes', node => {
        if ('target' in node) {
            node.setAttribute('target', '_blank');
            node.setAttribute('rel', 'noopener');
        }
    });

    purifier.addHook('uponSanitizeAttribute', (node, data, config) => {
        if (!config.MESSAGE_SANITIZE) return;
        if (data.attrName === 'id') {
            data.keepAttr = false;
            return;
        }
        if (data.attrName === 'class' && data.attrValue) {
            data.attrValue = data.attrValue
                .split(/\s+/)
                .filter(Boolean)
                .map(token => isExemptCustomClass(token) ? token : `custom-${token}`)
                .join(' ');
            return;
        }
        if (!mediaAllowed && data.attrName === 'style' && data.attrValue) {
            const stripped = stripExternalInlineStyle(data.attrValue, currentOrigin);
            if (!stripped) data.keepAttr = false;
            else data.attrValue = stripped;
            return;
        }
        if (!mediaAllowed && data.attrName === 'poster' && isExternalMediaUrl(data.attrValue, currentOrigin)) {
            data.keepAttr = false;
        }
    });

    purifier.addHook('uponSanitizeElement', (node, _data, config) => {
        if (!config.MESSAGE_SANITIZE) return;
        const UnknownElement = win?.HTMLUnknownElement ?? globalThis.HTMLUnknownElement;
        const ElementCtor = win?.Element ?? globalThis.Element;
        const MediaElement = win?.HTMLMediaElement ?? globalThis.HTMLMediaElement;
        const doc = node?.ownerDocument ?? win?.document;

        if (UnknownElement && node instanceof UnknownElement && doc) {
            node.innerHTML = node.innerHTML.trim();
            const candidates = [];
            const walker = doc.createTreeWalker(node, 4);
            while (walker.nextNode()) {
                const textNode = walker.currentNode;
                if (!textNode.data.includes('\n')) continue;
                if (textNode.parentElement?.closest('pre')) continue;
                candidates.push(textNode);
            }
            for (const textNode of candidates) {
                const parts = textNode.data.split('\n');
                const fragment = doc.createDocumentFragment();
                parts.forEach((part, idx) => {
                    if (part.length) fragment.appendChild(doc.createTextNode(part));
                    if (idx < parts.length - 1) fragment.appendChild(doc.createElement('br'));
                });
                textNode.replaceWith(fragment);
            }
        }

        if (mediaAllowed || !ElementCtor || !(node instanceof ElementCtor)) return;
        if (!MEDIA_TAGS.has(node.tagName)) return;

        const src = node.getAttribute('src');
        const dataAttr = node.getAttribute('data');
        const srcset = node.getAttribute('srcset');
        const poster = node.getAttribute('poster');
        let removeNode = false;

        if (src && isExternalMediaUrl(src, currentOrigin)) removeNode = true;
        if (dataAttr && isExternalMediaUrl(dataAttr, currentOrigin)) removeNode = true;
        if (srcset) {
            for (const candidate of srcset.split(',')) {
                const [url] = candidate.trim().split(/\s+/);
                if (isExternalMediaUrl(url, currentOrigin)) {
                    removeNode = true;
                    break;
                }
            }
        }
        if (poster && isExternalMediaUrl(poster, currentOrigin)) {
            node.removeAttribute('poster');
        }

        if (removeNode) {
            if (MediaElement && node instanceof MediaElement) {
                node.autoplay = false;
                try { node.pause(); } catch {}
            }
            node.remove();
        }
    });

    function ensureConverter(escapeStrings) {
        if (converter && exclusionKey === escapeStrings) return converter;
        exclusionKey = escapeStrings;
        const extensions = [];
        if (typeof showdownExtras?.markdownUnderscoreExt === 'function') {
            extensions.push(showdownExtras.markdownUnderscoreExt());
        }
        converter = new libs.showdown.Converter({
            emoji: true,
            literalMidWordUnderscores: true,
            parseImgDimensions: true,
            tables: true,
            underline: true,
            simpleLineBreaks: true,
            strikethrough: true,
            disableForced4SpacesIndentedSublists: true,
            extensions,
        });
        const localExclusion = createLocalExclusionExtension(escapeStrings, utils.escapeRegex);
        if (localExclusion.length) {
            converter.addExtension(() => localExclusion, 'exclusion');
        }
        return converter;
    }

    function formatText(rawText, { name = '', role = 'assistant' } = {}) {
        if (!rawText) return '';
        const current = power.power_user ?? {};
        const autoFix = !!current.auto_fix_generated_markdown;
        const encodeTags = !!current.encode_tags;
        const allowName2 = current.allow_name2_display !== false;
        const escapeStrings = String(current.markdown_escape_strings ?? '')
            .split(',')
            .filter(value => !/{{|}}|<%|%>/.test(value))
            .join(',');
        const reasoningPrefix = String(current.reasoning?.prefix ?? '');
        const reasoningSuffix = String(current.reasoning?.suffix ?? '');

        let mes = String(rawText);
        if (autoFix && typeof power.fixMarkdown === 'function') {
            mes = power.fixMarkdown(mes, true);
        }
        if (encodeTags) {
            mes = utils.canUseNegativeLookbehind()
                ? mes.replaceAll('<', '&lt;').replace(new RegExp('(?<!^|\\n\\s*)>', 'g'), '&gt;')
                : mes.replaceAll('<', '&lt;').replaceAll('>', '&gt;');
        }
        for (const token of [reasoningPrefix, reasoningSuffix]) {
            if (token && token.trim().length && mes.includes(token)) {
                mes = mes.replace(token, utils.escapeHtml(token));
            }
        }
        const quoteSentinel = String.fromCharCode(0xFFFE);
        if (!encodeTags) {
            mes = mes.replace(MESSAGE_TAG_QUOTES, (_, contents) => '<' + contents.replace(/"/g, quoteSentinel) + '>');
        }
        mes = mes.replace(MESSAGE_QUOTES, (match, p1, p2, p3, p4, p5, p6) => {
            if (p1) return `<q>"${p1.slice(1, -1)}"</q>`;
            if (p2) return `<q>“${p2.slice(1, -1)}”</q>`;
            if (p3) return `<q>«${p3.slice(1, -1)}»</q>`;
            if (p4) return `<q>「${p4.slice(1, -1)}」</q>`;
            if (p5) return `<q>『${p5.slice(1, -1)}』</q>`;
            if (p6) return `<q>＂${p6.slice(1, -1)}＂</q>`;
            return match;
        });
        if (!encodeTags) {
            mes = mes.replaceAll(quoteSentinel, '"');
        }
        mes = mes.replaceAll('\\begin{align*}', '$$').replaceAll('\\end{align*}', '$$');
        mes = ensureConverter(escapeStrings).makeHtml(mes);
        mes = mes.replace(/<code(.*?)>[\s\S]*?<\/code>/g, match => match.replace(/\n/gm, '\u0000'));
        mes = mes.replace(/\u0000/g, '\n').trim();
        mes = mes.replace(/<code(.*?)>[\s\S]*?<\/code>/g, match => match.replace(/&amp;/g, '&'));
        if (!allowName2 && name && role !== 'user') {
            mes = mes.replace(new RegExp(`(^|\\n)${utils.escapeRegex(name)}:`, 'g'), '$1');
        }
        return mes;
    }

    return {
        render(text, { name = '', role = 'assistant', selector, scope } = {}) {
            if (failed) return null;
            try {
                const current = power.power_user ?? {};
                mediaAllowed = !current.forbid_external_media;
                currentOrigin = win?.location?.origin ?? '';
                const formatted = formatText(text, { name, role });
                const encoded = chats.encodeStyleTags(formatted);
                const sanitized = purifier.sanitize(encoded, {
                    RETURN_DOM: false,
                    RETURN_DOM_FRAGMENT: false,
                    RETURN_TRUSTED_TYPE: false,
                    MESSAGE_SANITIZE: true,
                    ADD_TAGS: ['custom-style'],
                });
                const doc = win?.document ?? globalThis.document;
                const template = doc.createElement('template');
                template.innerHTML = sanitized;
                for (const style of template.content.querySelectorAll('style')) style.remove();
                const prefix = `${selector} `;
                for (const node of template.content.querySelectorAll('custom-style')) {
                    try {
                        const styleText = decodeTtStyleContent(node.textContent, {
                            css: libs.css,
                            prefix,
                            mediaAllowed,
                            origin: currentOrigin,
                        });
                        const style = doc.createElement('style');
                        style.textContent = styleText;
                        node.replaceWith(style);
                    } catch (error) {
                        diagnostics?.warn('解析正文样式块', error);
                        node.remove();
                    }
                }
                scopeProseAnimations(template.content, scope);
                return template.content;
            } catch (error) {
                failed = true;
                diagnostics?.warn('TauriTavern 正文渲染失败', error);
                return null;
            }
        },
        decorate(body) {
            if (!body || typeof libs.getHljs !== 'function') return;
            const codes = body.querySelectorAll?.('pre code');
            if (!codes?.length) return;
            const version = String(++highlightSeq);
            body.dataset.teaHljsVersion = version;
            void Promise.resolve(libs.getHljs()).then(hljs => {
                if (!hljs || !body.isConnected || body.dataset.teaHljsVersion !== version) return;
                for (const code of body.querySelectorAll('pre code')) {
                    if (code.dataset.highlighted === 'yes') continue;
                    hljs.highlightElement(code);
                }
            }).catch(error => {
                diagnostics?.warn('代码高亮加载失败', error);
            });
        },
    };
}

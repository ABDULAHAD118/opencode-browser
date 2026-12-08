// Page reader: turns the DOM into an accessibility-style tree with stable refs.
//
//   const { tree, count } = window.__ocA11y({ maxDepth: 12 });
//
// Every element in the tree gets a `data-ocref="e12"` attribute, so a click can
// find the exact node later without a fragile CSS path. Masked fields are
// reported as "[redacted]" and never carry their value.
(() => {
  if (window.__ocA11yInstalled) return;
  window.__ocA11yInstalled = true;

  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "LINK", "META", "HEAD"]);
  const INTERACTIVE = new Set([
    "A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "LABEL", "OPTION", "DETAILS",
  ]);
  const MASKED = new Set(["password", "hidden"]);

  let counter = 0;

  function roleOf(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button") return "button";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button") return "button";
      return "textbox";
    }
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "img") return "image";
    if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") return "heading";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    if (tag === "ul" || tag === "ol") return "list";
    if (tag === "li") return "listitem";
    if (tag === "table") return "table";
    return "generic";
  }

  function nameOf(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => (document.getElementById(id)?.textContent || "").trim())
        .filter(Boolean)
        .join(" ");
      if (text) return text;
    }
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (MASKED.has(type)) return "[redacted]";
      const value = el.value && String(el.value).trim();
      if (value) return value.slice(0, 80);
      return el.getAttribute("placeholder") || el.getAttribute("name") || "";
    }
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, 120);
    const title = el.getAttribute("title") || el.getAttribute("alt");
    return title ? title.trim().slice(0, 120) : "";
  }

  function visible(el) {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    return true;
  }

  function walk(el, depth, maxDepth, out) {
    if (depth > maxDepth) return;
    if (SKIP.has(el.tagName)) return;
    if (el.getAttribute("aria-hidden") === "true") return;

    let emitted = false;
    const role = roleOf(el);
    const interactive = INTERACTIVE.has(el.tagName) || ["button", "link", "textbox", "combobox", "checkbox", "radio"].includes(role);

    if (visible(el)) {
      const name = nameOf(el);
      const worthShowing = interactive || role === "heading" || (name && ["main", "navigation", "list", "listitem", "table"].includes(role));
      if (worthShowing && (interactive || role === "heading")) {
        if (!el.dataset.ocref) el.dataset.ocref = "e" + ++counter;
        const bits = [`[ref=${el.dataset.ocref}]`, role];
        if (name) bits.push(JSON.stringify(name));
        if (el.tagName === "A" && el.getAttribute("href")) bits.push(`-> ${el.getAttribute("href").slice(0, 120)}`);
        if (el.tagName === "INPUT") {
          const type = (el.getAttribute("type") || "text").toLowerCase();
          if (MASKED.has(type)) bits.push("(masked)");
          else if (type === "checkbox" || type === "radio") bits.push(el.checked ? "(checked)" : "(unchecked)");
          else if (el.value) bits.push(`value=${JSON.stringify(String(el.value).slice(0, 60))}`);
        }
        if (el.disabled) bits.push("(disabled)");
        out.push(`${"  ".repeat(depth)}${bits.join(" ")}`);
        emitted = true;
        if (["link", "button", "textbox", "combobox", "checkbox", "radio"].includes(role)) return;
      }
    }

    for (const child of el.children) walk(child, emitted ? depth + 1 : depth, maxDepth, out);
  }

  window.__ocA11y = ({ maxDepth = 12, rootSelector = null } = {}) => {
    counter = 0;
    const out = [];
    const root = (rootSelector && document.querySelector(rootSelector)) || document.body;
    if (!root) return { tree: "(empty document)", count: 0 };
    walk(root, 0, Math.max(1, Math.min(maxDepth, 20)), out);
    return { tree: out.join("\n"), count: out.length };
  };
})();

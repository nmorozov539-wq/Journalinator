/**
 * Detached link adapter. Note links, pin links and previews can share this
 * output. Endpoint identity, hit paths, routes and undo remain host-owned.
 */
import { looseTails } from "../../link-thread.mjs";
import { appendAmberThread } from "./amber-art.mjs";
import { mixHex } from "../color.mjs";
import { cloneJson, deepFreeze } from "../schema.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

const FALLBACK_LAYERS = Object.freeze([
  { role: "shadow", widthFactor: 4.3, opacity: 0.5, dx: 0.7, dy: 1.5, dash: null, dashOffset: 0, color: "shadow" },
  { role: "dark", widthFactor: 3.4, opacity: 1, dx: 0, dy: 0, dash: null, dashOffset: 0, color: "primary" },
  { role: "core", widthFactor: 2.55, opacity: 1, dx: 0, dy: 0, dash: null, dashOffset: 0, color: "primary" },
  { role: "highlight", widthFactor: 1, opacity: 0.74, dx: 0, dy: -0.65, dash: null, dashOffset: 0, color: "highlight" },
  { role: "fine", widthFactor: 0.38, opacity: 0.7, dx: 0, dy: -0.9, dash: null, dashOffset: 0, color: "highlight" }
]);

function pathData(input) {
  if (typeof input === "string") return input;
  if (input && typeof input.d === "string") return input.d;
  if (input && typeof input.path === "string") return input.path;
  return "";
}

function layerColor(role, appearance) {
  if (role === "shadow") return "#000000";
  if (role === "secondary") return appearance.secondaryColor;
  if (role === "highlight") return mixHex(appearance.color, "#ffffff", 0.28);
  return appearance.color;
}

/**
 * @param {{appearance:Object,path:string|Object,start?:Object,end?:Object,document:Document}} input
 */
export function renderLink({ appearance, path, start, end, document }) {
  if (!document?.createElementNS) throw new Error("Journalinator: renderLink requires a document");
  const diagnostics = [];
  const d = pathData(path);
  if (!d) throw new Error("Journalinator: renderLink requires path data");
  const material = appearance?.material ?? { base: 3.4, layers: FALLBACK_LAYERS };
  const base = Number(material.base) || 3.4;
  const k = (Number(appearance?.thickness) || 7) / base;
  const layers = Array.isArray(material.layers) && material.layers.length ? material.layers : FALLBACK_LAYERS;
  const group = document.createElementNS(SVG_NS, "g");
  group.setAttribute("class", "jn-ap-link");
  group.setAttribute("data-jn-appearance-link", appearance?.materialId ?? "journalinator:link-linen");
  group.style.setProperty("--jn-ap-link-primary", appearance?.color ?? "#b85d4d");
  group.style.setProperty("--jn-ap-link-secondary", appearance?.secondaryColor ?? "#c7a45e");
  group.style.setProperty("--jn-ap-link-k", String(Math.round(k * 10000) / 10000));
  group.style.setProperty("--jn-ap-link-width", String(appearance?.thickness ?? 7));

  const geometryLayers = [];
  for (const layer of layers) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(String(layer.role ?? ""))) {
      diagnostics.push({ code: "invalid-input", path: "/material/layers", message: "invalid layer role" });
      continue;
    }
    const stroke = document.createElementNS(SVG_NS, "path");
    stroke.setAttribute("d", d);
    stroke.setAttribute("fill", "none");
    stroke.setAttribute("stroke", layerColor(layer.color, appearance ?? {}));
    stroke.setAttribute("stroke-width", String((Number(layer.widthFactor) || 1) * k));
    stroke.setAttribute("stroke-opacity", String(layer.opacity ?? 1));
    stroke.setAttribute("stroke-linecap", "round");
    stroke.setAttribute("stroke-linejoin", "round");
    const dx = (Number(layer.dx) || 0) * k;
    const dy = (Number(layer.dy) || 0) * k;
    if (dx || dy) stroke.setAttribute("transform", `translate(${dx} ${dy})`);
    const thickness = Number(appearance?.thickness) || 7;
    const interruptedDash = appearance?.pattern === "interrupted"
      ? [Math.max(10, thickness * 6), Math.max(5, thickness * 3)] : null;
    const dash = interruptedDash ?? (layer.dash ? layer.dash.map(value => value * k) : null);
    if (dash) stroke.setAttribute("stroke-dasharray", dash.join(" "));
    if (Number.isFinite(layer.dashOffset)) stroke.setAttribute("stroke-dashoffset", String(layer.dashOffset * k));
    stroke.setAttribute("class", `jn-ap-link-layer jn-ap-link-${layer.role}`);
    group.append(stroke);
    geometryLayers.push({
      role: layer.role,
      width: (Number(layer.widthFactor) || 1) * k,
      opacity: layer.opacity ?? 1,
      dx, dy,
      dash: cloneJson(dash),
      dashOffset: Number.isFinite(layer.dashOffset) ? layer.dashOffset * k : 0,
      stroke
    });
  }

  if (appearance?.pattern === "alternating") {
    const thickness = Number(appearance?.thickness) || 7;
    const accentDash = [Math.max(12, thickness * 6), Math.max(12, thickness * 6)];
    const accentGroup = document.createElementNS(SVG_NS, "g");
    accentGroup.setAttribute("class", "jn-ap-link-accent");
    for (const layer of layers) {
      const stroke = document.createElementNS(SVG_NS, "path");
      stroke.setAttribute("d", d);
      stroke.setAttribute("fill", "none");
      stroke.setAttribute("stroke", layer.color === "shadow"
        ? "#000000" : mixHex(appearance?.secondaryColor ?? appearance?.color, "#ffffff",
          layer.color === "highlight" ? 0.28 : 0));
      stroke.setAttribute("stroke-width", String((Number(layer.widthFactor) || 1) * k));
      stroke.setAttribute("stroke-opacity", String(layer.opacity ?? 1));
      stroke.setAttribute("stroke-linecap", "round");
      stroke.setAttribute("stroke-linejoin", "round");
      const dx = (Number(layer.dx) || 0) * k;
      const dy = (Number(layer.dy) || 0) * k;
      if (dx || dy) stroke.setAttribute("transform", `translate(${dx} ${dy})`);
      stroke.setAttribute("stroke-dasharray", accentDash.join(" "));
      stroke.setAttribute("class", `jn-ap-link-accent-layer jn-ap-link-${layer.role}`);
      accentGroup.append(stroke);
      geometryLayers.push({
        role: `accent-${layer.role}`,
        width: (Number(layer.widthFactor) || 1) * k,
        opacity: layer.opacity ?? 1,
        dx, dy,
        dash: [...accentDash],
        dashOffset: 0,
        stroke
      });
    }
    group.append(accentGroup);
  }

  if (appearance?.ends === "loose" && start?.nx !== undefined && end?.nx !== undefined) {
    for (const tail of looseTails(start, end)) {
      const stroke = document.createElementNS(SVG_NS, "path");
      stroke.setAttribute("d", tail.d);
      stroke.setAttribute("fill", "none");
      stroke.setAttribute("stroke", appearance.color);
      stroke.setAttribute("stroke-width", String(Math.max(0.5, k * 0.7)));
      stroke.setAttribute("stroke-linecap", "round");
      stroke.setAttribute("class", `jn-ap-link-tail jn-ap-link-${tail.role}`);
      group.append(stroke);
    }
  }

  appendAmberThread(group, appearance, d, document);
  const fragment = document.createDocumentFragment();
  fragment.append(group);
  return {
    fragment,
    geometry: deepFreeze(cloneJson({
      d,
      thickness: appearance?.thickness ?? 7,
      base,
      k,
      layers: geometryLayers.map(({ stroke, ...rest }) => rest)
    })),
    diagnostics
  };
}

export default renderLink;

import WebKit

/// Makes a message readable in the dark, as the web's reader does (`src/components/messages/email-theme.ts`,
/// of which the script is a port, so change both together).
///
/// A message is designed for white paper: it often paints its own white boxes and leaves the
/// text in them at the default colour. The page puts it on white paper in the dark too, so it is
/// always readable; this script then turns each box dark and lifts each colour until it reads
/// on its new ground, keeping saturated buttons and pictures as they are. The message's own
/// JavaScript stays off: the script runs in a world of the app's own, which the page cannot reach.
enum MailColors {
	static let world = WKContentWorld.world(name: "mailflare.colors")

	static var userScript: WKUserScript {
		WKUserScript(source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: world)
	}

	/// What the reader calls to show the message's own colours (true) or adapted ones (false).
	static func showOriginal(_ original: Bool) -> String {
		"window.mailflareColors && window.mailflareColors(\(original))"
	}

	private static let script = #"""
	(() => {
		const paper = [255, 255, 255, 1];
		const ink = [232, 234, 237, 1];
		const luminance = color => {
			const linear = color.slice(0, 3).map(value => { const c = value / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
			return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
		};
		const blend = (front, back) => [0, 1, 2].map(i => front[i] * front[3] + back[i] * (1 - front[3])).concat(1);
		const contrast = (front, back) => {
			const a = luminance(blend(front, back)), b = luminance(back);
			return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
		};
		const surface = color => {
			if (!color[3]) return color;
			const light = luminance(color), channels = color.slice(0, 3), spread = Math.max(...channels) - Math.min(...channels);
			if (light < 0.08 || spread > 48 && light < 0.35) return color;
			const average = channels.reduce((sum, value) => sum + value, 0) / 3;
			return channels.map(value => Math.round(Math.max(18, Math.min(80, 32 + (value - average) * 0.22 + (1 - light) * 10)))).concat(color[3]);
		};
		const readable = (color, background, minimum = 4.5) => {
			if (!color[3]) return color;
			const channels = color.slice(0, 3);
			if (minimum === 4.5 && luminance(color) < 0.4 && Math.max(...channels) - Math.min(...channels) < 30 && contrast(ink, background) >= minimum) return ink;
			if (contrast(color, background) >= minimum) return color;
			for (let step = 1; step <= 20; step++) {
				const fraction = step / 20;
				const candidate = color.slice(0, 3).map((value, i) => Math.round(value + (ink[i] - value) * fraction)).concat(1);
				if (contrast(candidate, background) >= minimum) return candidate;
			}
			const black = [0, 0, 0, 1];
			return contrast(ink, background) >= contrast(black, background) ? ink : black;
		};
		const cssColor = color => `rgba(${color[0]},${color[1]},${color[2]},${color[3]})`;

		const root = document.querySelector("mailflare-message");
		if (!root) return;
		const saved = new Map();
		const schemes = new Map();
		let applied = false;
		// A message's own rules for light and dark follow the colours shown, not the system's setting:
		// its dark rules on the white paper of the original colours would put white text on white.
		const followScheme = dark => {
			const visit = rules => {
				for (const rule of Array.from(rules)) {
					if (rule instanceof CSSMediaRule) {
						const original = schemes.get(rule) ?? rule.media.mediaText;
						if (/prefers-color-scheme/i.test(original)) {
							schemes.set(rule, original);
							rule.media.mediaText = original.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/gi, (_, scheme) => (scheme.toLowerCase() === "dark") === dark ? "(min-width: 0px)" : "(min-width: 100000px)");
						}
					}
					if ("cssRules" in rule) visit(rule.cssRules);
				}
			};
			for (const sheet of Array.from(document.styleSheets)) {
				if (!sheet.ownerNode || !root.contains(sheet.ownerNode)) continue;
				try { visit(sheet.cssRules); } catch {}
			}
		};
		const restore = () => {
			for (const [element, original] of saved) {
				if (original === null) {
					const attribute = element.getAttributeNode("style");
					if (attribute) element.removeAttributeNode(attribute);
				} else element.setAttribute("style", original);
			}
			saved.clear(); applied = false;
		};
		const setDark = dark => {
			followScheme(dark);
			if (dark === applied) return;
			if (!dark) { restore(); return; }
			const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
			if (!context) return;
			const colors = new Map();
			const parse = value => {
				const previous = colors.get(value); if (previous) return previous;
				context.clearRect(0, 0, 1, 1); context.fillStyle = value; context.fillRect(0, 0, 1, 1);
				const pixel = context.getImageData(0, 0, 1, 1).data;
				const result = [pixel[0], pixel[1], pixel[2], pixel[3] / 255]; colors.set(value, result); return result;
			};
			// Read before writing, so child snapshots still describe the original design.
			const entries = Array.from(root.querySelectorAll("*")).filter(element => element.style && element.tagName !== "STYLE" && !element.hasAttribute("data-email-layout")).map(element => {
				const originalStyle = element.getAttribute("style");
				const style = getComputedStyle(element);
				return { element, originalStyle, color: parse(style.color), fill: parse(style.getPropertyValue("-webkit-text-fill-color")), background: parse(style.backgroundColor), image: style.backgroundImage, textShadow: style.textShadow, borders: ["top", "right", "bottom", "left"].map(side => ({ name: `border-${side}-color`, color: parse(style.getPropertyValue(`border-${side}-color`)) })) };
			});
			const backgrounds = new Map();
			for (const entry of entries) {
				const { element } = entry;
				const parent = element.parentElement ? backgrounds.get(element.parentElement) : undefined;
				const originalBackground = blend(entry.background, parent?.original ?? paper);
				// The reader's own ground in the dark (`Theme.background`).
				const darkBackground = blend(surface(entry.background), parent?.dark ?? [32, 33, 36, 1]);
				backgrounds.set(element, { original: originalBackground, dark: darkBackground });
				saved.set(element, entry.originalStyle);
				const set = (name, value) => element.style.setProperty(name, value, "important");
				if (!element.parentElement || element.parentElement.hasAttribute("data-email-layout")) set("color-scheme", "dark");
				if (element.tagName === "IMG") {
					// Keep transparent logos readable on their original canvas; do not invert photos.
					set("background-color", cssColor(originalBackground)); set("color", cssColor(entry.color));
				} else {
					set("background-color", cssColor(surface(entry.background)));
					set("color", cssColor(readable(entry.color, darkBackground)));
				// Some messages paint their text with `-webkit-text-fill-color`, which wins over `color`;
				// where it only follows `color`, this gives the same colour.
				set("-webkit-text-fill-color", cssColor(readable(entry.fill, darkBackground)));
					for (const border of entry.borders) set(border.name, cssColor(readable(border.color, darkBackground, 1.5)));
					if (entry.image !== "none" && !/url\(|image-set\(/i.test(entry.image)) set("background-image", "none");
					if (entry.textShadow !== "none") set("text-shadow", "none");
				}
			}
			applied = true;
		};

		const media = matchMedia("(prefers-color-scheme: dark)");
		let original = false;
		const synchronize = () => {
			// The paper goes first, so what is read describes the message on white.
			document.documentElement.classList.remove("adapted");
			setDark(media.matches && !original);
			if (applied) document.documentElement.classList.add("adapted");
		};
		media.addEventListener("change", synchronize);
		window.mailflareColors = value => { original = value; synchronize(); };
		synchronize();
	})();
	"""#
}

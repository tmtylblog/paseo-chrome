import type { Page } from "./browser-types";

/** Frames that serve a bot challenge, and whose they are. */
const CHALLENGE_FRAMES: [RegExp, string][] = [
  [/challenges\.cloudflare\.com/i, "Cloudflare Turnstile"],
  [/hcaptcha\.com/i, "hCaptcha"],
  [/google\.com\/recaptcha|recaptcha\.net/i, "reCAPTCHA"],
  [/captcha-delivery\.com/i, "DataDome"],
  [/arkoselabs\.com|funcaptcha/i, "Arkose"],
  [/px-cdn\.net|px-captcha|perimeterx/i, "HUMAN (PerimeterX)"],
];
const CHALLENGE_TITLES = /^(just a moment|attention required|robot or human|access denied|pardon our interruption|please verify you are a human|before we continue)/i;
const CHALLENGE_TEXT = /press (&|and) hold|verify (that )?you are (a )?human|are you a robot|robot or human\?|complete the security check|checking (if the site connection is secure|your browser)/i;

/**
 * Whether the page is showing a bot check (CAPTCHA, Turnstile, press-and-hold and the like), and
 * which. Challenge frames only count when they're big enough to see, since many ordinary pages load
 * invisible reCAPTCHA or Turnstile. Reads the page from Patchright's isolated world.
 */
export async function detectChallenge(page: Page): Promise<string | null> {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const match = CHALLENGE_FRAMES.find(([pattern]) => pattern.test(frame.url()));
    if (!match) continue;
    const box = await frame
      .frameElement()
      .then((element) => element.boundingBox())
      .catch(() => null);
    if (box && box.width >= 40 && box.height >= 40) return match[1];
  }
  const title = await page.title().catch(() => "");
  if (CHALLENGE_TITLES.test(title.trim())) return `a "${title.trim()}" page`;
  const text = (await page.evaluate("document.body ? document.body.innerText.slice(0, 4000) : ''").catch(() => "")) as string;
  const found = CHALLENGE_TEXT.exec(text);
  return found ? `a "${found[0]}" check` : null;
}

export function challengeMessage(tab: number, what: string, windowTitle: string, pc: string): string {
  return (
    `Tab ${tab} is showing a bot check (${what}). Don't try to solve it, and never use a CAPTCHA-solving service. ` +
    `Stop, call show_window with pageId ${tab} so the window comes to the front, then ask the user in a popup to solve it themselves in the "${windowTitle}" window on ${pc}. ` +
    `Don't type into the tab while you wait; when they say it's done, take a snapshot and carry on.`
  );
}

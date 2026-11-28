/**
 * The browser half of the web host: a renderer, and nothing more.
 *
 * Bundled to `client.js` and served with a CSP that forbids inline script, so
 * this file (with the modules it imports) is the only JavaScript the page runs.
 * Three rules hold throughout:
 *
 *   - it never infers an outcome. Every card, pill and status it draws comes
 *     from a host event or from `state`; the page has no opinion about whether
 *     a tool succeeded, and cannot acquire one by watching the UI.
 *   - it never builds markup from text it did not write. Model output, tool
 *     output and error strings all reach the DOM as text nodes — answers
 *     through `@localharness/markdown`, which builds elements from parsed
 *     Markdown one by one — because everything rendered here is untrusted
 *     input. `innerHTML` appears nowhere in the page's code.
 *   - a decision is only ever a message back to the host. A card sends a
 *     choice; the host owns what that choice means and when it stops applying.
 *
 * The page is split by what it draws: `core/` holds the element lookups, the
 * shared state, preferences and small helpers; `conversation/` the log, the
 * tool cards, the voice that reads answers and the host's event stream;
 * `chrome/` the top bar, the sidebar, the dialogs and the keyboard; and
 * `composer/` everything that becomes a message. No module does anything when
 * it is loaded beyond looking up its elements: the wiring happens here, once,
 * in this order.
 */
import { wireDialogs } from "./chrome/dialogs.js";
import { wireNotifications, wirePresence } from "./chrome/notifications.js";
import { wireOtherDevices } from "./chrome/otherDevices.js";
import { renderSettings, wireSettings } from "./chrome/settings.js";
import { wireShortcuts } from "./chrome/shortcuts.js";
import { wireSidebar } from "./chrome/sidebar.js";
import { wireSessionControls } from "./chrome/topbar.js";
import { wireFileDrop } from "./composer/attachments.js";
import { refreshSend, wireComposer } from "./composer/composer.js";
import { wireMicrophone } from "./composer/microphone.js";
import { connectEvents } from "./conversation/hostEvents.js";
import { wireScroll } from "./conversation/scroll.js";
import { wireVoices } from "./conversation/speaker.js";
import { applyTheme, applyTranslations, watchColorScheme } from "./core/preferences.js";

watchColorScheme();
applyTheme();
applyTranslations();
wireSidebar();
wireOtherDevices();
wireScroll();
wireVoices();
wireComposer();
wireFileDrop();
wireMicrophone();
wireSessionControls();
wireSettings();
wireDialogs();
wireShortcuts();
wirePresence();
wireNotifications();
connectEvents();
refreshSend();
renderSettings();

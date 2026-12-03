import { sleep } from "../helpers.mjs";
import { ensureBaseBoard } from "../seed.mjs";

// Phase 6: Zero-token Cloudflare Access cookie login verification in real Chromium (defaults to runs)
export async function runAccessAuthPhase(ctx) {
  await ensureBaseBoard(ctx);
  const { cdpClient, hubUrl, accessMaterial } = ctx;

  await cdpClient.setViewport(1440, 900, false);
  await cdpClient.evalJS(`localStorage.removeItem("ahub-token")`);
  await cdpClient.send("Network.enable");
  const cookieRes = await cdpClient.send("Network.setCookie", {
    name: "CF_Authorization",
    value: accessMaterial.accessJwt,
    url: hubUrl,
    path: "/",
    httpOnly: true,
    sameSite: "Lax"
  });
  if (!cookieRes?.success) {
    throw new Error(`Failed to set CF_Authorization cookie in Chromium: ${JSON.stringify(cookieRes)}`);
  }
  await cdpClient.send("Page.navigate", { url: `${hubUrl}/` });

  let cookieState = null;
  for (let i = 0; i < 120; i++) {
    cookieState = await cdpClient.evalJS(`
      (() => {
        const s = window.__AHUB_EVAL__?.getState();
        const storedToken = localStorage.getItem("ahub-token");
        if (!s || s.streamStatus !== "connected" || s.authKind !== "access_jwt") return null;
        return { ...s, storedToken };
      })()
    `);
    if (cookieState) break;
    await sleep(83);
  }
  if (
    !cookieState ||
    cookieState.storedToken !== null ||
    cookieState.nodes.length < 2 ||
    cookieState.workspaceMode !== "runs" ||
    cookieState.pendingDrawerOpen !== false
  ) {
    throw new Error(`Zero-token Cloudflare Access cookie flow failed: ${JSON.stringify(cookieState)}`);
  }

  await cdpClient.clickSelector('[data-testid="open-keys-btn"]');
  await sleep(350);
  const keysDialogInfo = await cdpClient.evalJS(`
    (() => {
      const dialog = document.querySelector('[data-testid="keys-dialog"]');
      const errText = dialog?.querySelector('div[class*="status-failed"]')?.textContent ?? "";
      const hasMacKey = Boolean(dialog?.textContent?.includes("node-macmini"));
      return { open: Boolean(dialog), errText, hasMacKey };
    })()
  `);
  if (!keysDialogInfo.open || keysDialogInfo.errText || !keysDialogInfo.hasMacKey) {
    throw new Error(`KeysDialog failed under Access cookie auth: ${JSON.stringify(keysDialogInfo)}`);
  }
}

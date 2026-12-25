import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const ladybirdUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Ladybird/2026.48.1 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36"
const chromeUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36"

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal("navigator", {
    userAgent: ladybirdUA,
    platform: "MacIntel",
    maxTouchPoints: 0,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("browser identification", () => {
  it("recognizes the real Ladybird UA ahead of compatibility tokens", async () => {
    const { getCharacteristic, getDeviceString } = await import("./characteristic")
    expect(getCharacteristic()).toMatchObject({
      isPC: true,
      isMac: true,
      isMobile: false,
      isLadybird: true,
      isChrome: false,
      isSafari: false,
      isEdge: false,
      isFirefox: false,
      browserVersion: "2026.48.1",
    })
    expect(getDeviceString()).toBe("PC Mac Ladybird v2026.48.1")
  })

  it("does not fall back to Chrome's version when Ladybird's version is absent", async () => {
    vi.stubGlobal("navigator", { userAgent: ladybirdUA.replace("2026.48.1", "") })
    const { getCharacteristic, getDeviceString } = await import("./characteristic")
    expect(getCharacteristic()).toMatchObject({
      isLadybird: true,
      isChrome: false,
      isSafari: false,
      browserVersion: undefined,
    })
    expect(getDeviceString().trim()).toBe("PC Mac Ladybird")
  })

  it.each([
    [chromeUA, "isChrome", "153.0.0.0", "Chrome"],
    [`${chromeUA} Edg/153.0.0.0`, "isEdge", "153.0.0.0", "Chrome Edge"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15", "isSafari", "18.5", "Safari"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0", "isFirefox", "145.0", "Firefox"],
  ])("preserves %s identification", async (userAgent, flag, version, name) => {
    vi.stubGlobal("navigator", { userAgent })
    const { getCharacteristic, getDeviceString } = await import("./characteristic")
    expect(getCharacteristic()).toMatchObject({
      [flag]: true,
      isLadybird: false,
      browserVersion: version,
    })
    expect(getDeviceString()).toBe(`PC Mac ${name} v${version}`)
  })
})

describe("capability checks for Ladybird", () => {
  it("does not enable Chrome or Safari features based on Ladybird's version", async () => {
    vi.stubGlobal("window", { Notification: {} })
    vi.stubGlobal("Notification", { requestPermission: vi.fn() })
    const { default: canIUse } = await import("./can-i-use")
    expect(canIUse.fedCM()).toBe(false)
    expect(canIUse.cssDetectTextOverflow()).toBe(false)
    expect(canIUse.canAddToHomeScreenInSafari()).toBeFalsy()
    expect(canIUse.webPush()).toBe(false)
    expect(canIUse.declarativeWebPush()).toBe(false)
  })

  it("requires both service workers and PushManager for web push", async () => {
    vi.stubGlobal("Notification", { requestPermission: vi.fn() })
    vi.stubGlobal("window", { Notification: {}, PushManager: {} })
    const { default: canIUse } = await import("./can-i-use")
    expect(canIUse.webPush()).toBe(false)
    vi.stubGlobal("navigator", { userAgent: ladybirdUA, serviceWorker: {} })
    expect(canIUse.webPush()).toBe(true)
    vi.stubGlobal("window", { Notification: {} })
    expect(canIUse.webPush()).toBe(false)
    expect(canIUse.declarativeWebPush()).toBe(false)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createPinia, setActivePinia } from "pinia"
import { effectScope, nextTick, reactive, ref, type EffectScope } from "vue"
import type { RouteAndLiuRouter } from "~/routes/liu-router"
import type { Res_OrderData } from "~/requests/req-types"
import { pageStates } from "~/utils/atom"
import type { WaitForOrderPaidResult } from "../../../utils/pay-tools"

const mocks = vi.hoisted(() => ({
  rr: {} as RouteAndLiuRouter,
  network: { level: 2 },
  visibility: { value: "visible" as "visible" | "hidden" },
  focused: { value: true },
  cha: { isWeChat: false, isAlipay: false, isMobile: false },
  keepData: {} as Record<string, unknown>,
  onceData: {} as Record<string, unknown>,
  hasLogin: true,
  pendingAlipayOrderId: undefined as string | undefined,
  fetchOrder: vi.fn(),
  buyViaAlipayWap: vi.fn(),
  buyViaWxpayJSAPI: vi.fn(),
  clearPendingAlipayPayment: vi.fn(),
  getWxGzhOpenid: vi.fn(),
  preloadAlipayWap: vi.fn(),
  redirectForWxGzhOpenid: vi.fn(),
  waitForOrderPaid: vi.fn(),
  showLoading: vi.fn(),
  hideLoading: vi.fn(),
  showModal: vi.fn(),
  showQRCodePopup: vi.fn(),
  lifecycle: {
    mounted: [] as (() => void)[],
    activated: [] as (() => void)[],
    deactivated: [] as (() => void)[],
    beforeUnmount: [] as (() => void)[],
  },
}))

vi.mock("vue", async () => {
  const actual = await vi.importActual<typeof import("vue")>("vue")
  return {
    ...actual,
    inject: () => mocks.cha,
    onMounted: (fn: () => void) => { mocks.lifecycle.mounted.push(fn) },
    onActivated: (fn: () => void) => { mocks.lifecycle.activated.push(fn) },
    onDeactivated: (fn: () => void) => { mocks.lifecycle.deactivated.push(fn) },
    onBeforeUnmount: (fn: () => void) => { mocks.lifecycle.beforeUnmount.push(fn) },
  }
})

vi.mock("~/routes/liu-router", () => ({ useRouteAndLiuRouter: () => mocks.rr }))
vi.mock("~/utils/liu-env", () => ({ default: { hasBackend: () => true } }))
vi.mock("~/hooks/stores/useNetworkStore", () => ({ useNetworkStore: () => mocks.network }))
vi.mock("~/utils/liu-api", () => ({ default: { getCharacteristic: () => mocks.cha } }))
vi.mock("~/utils/system/local-cache", () => ({
  default: {
    getKeepData: () => mocks.keepData,
    setKeepData: (key: string, value: unknown) => { mocks.keepData[key] = value },
    getOnceData: () => mocks.onceData,
    hasLoginWithBackend: () => mocks.hasLogin,
  },
}))
vi.mock("~/hooks/useVueUse", () => ({
  useDocumentVisibility: () => mocks.visibility,
  useWindowFocus: () => mocks.focused,
  useThrottleFn: <T extends (...args: unknown[]) => unknown>(fn: T) => fn,
}))
vi.mock("~/components/custom-ui", () => ({
  default: {
    showLoading: mocks.showLoading,
    hideLoading: mocks.hideLoading,
    showModal: mocks.showModal,
    showQRCodePopup: mocks.showQRCodePopup,
  },
}))
vi.mock("~/requests/shared", () => ({ fetchOrder: mocks.fetchOrder }))
vi.mock("../../../utils/pay-tools", () => ({
  buyViaAlipayWap: mocks.buyViaAlipayWap,
  buyViaWxpayJSAPI: mocks.buyViaWxpayJSAPI,
  clearPendingAlipayPayment: mocks.clearPendingAlipayPayment,
  getWxGzhOpenid: mocks.getWxGzhOpenid,
  isPendingAlipayPayment: (orderId: string) => mocks.pendingAlipayOrderId === orderId,
  preloadAlipayWap: mocks.preloadAlipayWap,
  redirectForWxGzhOpenid: mocks.redirectForWxGzhOpenid,
  waitForOrderPaid: mocks.waitForOrderPaid,
}))

import { usePaymentContent } from "./usePaymentContent"

function makeOrder(order_id: string, overrides: Partial<Res_OrderData> = {}): Res_OrderData {
  return {
    order_id,
    oState: "OK",
    orderStatus: "INIT",
    orderAmount: 15000,
    currency: "cny",
    symbol: "¥",
    orderType: "subscription",
    canPay: true,
    ...overrides,
  } as Res_OrderData
}

async function flushMicrotasks(rounds = 6) {
  for(let i = 0; i < rounds; i++) await Promise.resolve()
}

let scope: EffectScope | undefined

beforeEach(() => {
  vi.clearAllMocks()
  setActivePinia(createPinia())
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
  mocks.lifecycle.mounted = []
  mocks.lifecycle.activated = []
  mocks.lifecycle.deactivated = []
  mocks.lifecycle.beforeUnmount = []
  mocks.network = reactive({ level: 2 })
  mocks.visibility = ref("visible")
  mocks.focused = ref(true)
  mocks.cha = { isWeChat: false, isAlipay: false, isMobile: false }
  mocks.keepData = {}
  mocks.onceData = {}
  mocks.hasLogin = true
  mocks.pendingAlipayOrderId = undefined
  mocks.rr = {
    route: reactive({ name: "payment", params: { order_id: "order-A" }, query: {} }),
    router: {
      replace: vi.fn().mockResolvedValue(undefined),
      getStack: () => [{}],
    },
  } as unknown as RouteAndLiuRouter
  mocks.clearPendingAlipayPayment.mockImplementation(() => {
    mocks.pendingAlipayOrderId = undefined
  })
  mocks.fetchOrder.mockResolvedValue({
    code: "0000",
    data: { orderData: makeOrder("order-A") },
  })
  mocks.buyViaWxpayJSAPI.mockResolvedValue(true)
  mocks.waitForOrderPaid.mockResolvedValue({
    status: "paid",
    orderData: makeOrder("order-A", { orderStatus: "PAID", canPay: false }),
  })
})

afterEach(() => {
  scope?.stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function mountPaymentContent() {
  scope = effectScope()
  const mounted = scope.run(() => usePaymentContent())
  if(!mounted) throw new Error("Failed to mount usePaymentContent")
  return mounted
}

describe("Alipay pending payment recovery error handling", () => {
  it.each([
    ["E4004", pageStates.NO_DATA, true],
    ["E4003", pageStates.NO_AUTH, false],
  ] as const)("maps %s to error state immediately and stops polling", async (code, expectedState, clearsPending) => {
    vi.useFakeTimers()
    mocks.pendingAlipayOrderId = "order-A"
    mocks.fetchOrder.mockResolvedValue({ code })

    const { pcData } = mountPaymentContent()
    await flushMicrotasks()

    expect(pcData.state).toBe(expectedState)
    expect(mocks.fetchOrder).toHaveBeenCalledOnce()
    if(clearsPending) expect(mocks.clearPendingAlipayPayment).toHaveBeenCalledOnce()
    else expect(mocks.clearPendingAlipayPayment).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(30_000)
    expect(mocks.fetchOrder).toHaveBeenCalledOnce()
  })

  it("exits LOADING with NETWORK_ERR after 15 failed recovery polls", async () => {
    vi.useFakeTimers()
    mocks.pendingAlipayOrderId = "order-A"
    mocks.fetchOrder.mockResolvedValue({ code: "B0001" })

    const { pcData } = mountPaymentContent()
    await flushMicrotasks()
    expect(pcData.state).toBe(pageStates.LOADING)

    for(let i = 1; i < 15; i++) {
      await vi.advanceTimersByTimeAsync(2000)
      await flushMicrotasks()
    }

    expect(mocks.fetchOrder).toHaveBeenCalledTimes(15)
    expect(pcData.state).toBe(pageStates.NETWORK_ERR)
  })

  it("recovers to OK and navigates to payment-success when a later poll succeeds", async () => {
    vi.useFakeTimers()
    mocks.pendingAlipayOrderId = "order-A"
    mocks.fetchOrder
      .mockResolvedValueOnce({ code: "B0001" })
      .mockResolvedValueOnce({ code: "0000", data: { orderData: makeOrder("order-A") } })
      .mockResolvedValueOnce({
        code: "0000",
        data: { orderData: makeOrder("order-A", { orderStatus: "PAID", canPay: false }) },
      })

    const { pcData } = mountPaymentContent()
    await flushMicrotasks()
    expect(pcData.state).toBe(pageStates.LOADING)

    await vi.advanceTimersByTimeAsync(2000)
    await flushMicrotasks()
    expect(pcData.state).toBe(pageStates.OK)
    expect(pcData.od?.order_id).toBe("order-A")

    await vi.advanceTimersByTimeAsync(2000)
    await flushMicrotasks()
    expect(mocks.clearPendingAlipayPayment).toHaveBeenCalledOnce()
    expect(mocks.rr.router.replace).toHaveBeenCalledWith({ name: "payment-success" })
  })
})

describe("Wxpay JSAPI stale payment wait guards", () => {
  it("ignores a paid result after navigating away from the payment page (manual tap)", async () => {
    mocks.cha = { isWeChat: true, isAlipay: false, isMobile: true }
    mocks.keepData = { wx_gzh_openid: "openid-1" }

    let resolveWait!: (res: WaitForOrderPaidResult) => void
    let capturedSignal: AbortSignal | undefined
    mocks.waitForOrderPaid.mockImplementationOnce((_orderId: string, signal?: AbortSignal) => {
      capturedSignal = signal
      return new Promise<WaitForOrderPaidResult>(resolve => { resolveWait = resolve })
    })

    const { pcData, onTapWxpayJSAPI } = mountPaymentContent()
    await flushMicrotasks()
    expect(pcData.od?.order_id).toBe("order-A")

    onTapWxpayJSAPI()
    await flushMicrotasks()
    expect(mocks.showLoading).toHaveBeenCalledOnce()
    expect(capturedSignal?.aborted).toBe(false)

    Object.assign(mocks.rr.route, { name: "index", params: {}, query: {} })
    await nextTick()
    expect(capturedSignal?.aborted).toBe(true)
    expect(mocks.hideLoading).toHaveBeenCalledOnce()

    resolveWait({
      status: "paid",
      orderData: makeOrder("order-A", { orderStatus: "PAID", canPay: false }),
    })
    await flushMicrotasks()

    expect(pcData.od?.orderStatus).toBe("INIT")
    expect(mocks.rr.router.replace).not.toHaveBeenCalled()
  })

  it("ignores a paid result after switching to another order (manual tap)", async () => {
    mocks.cha = { isWeChat: true, isAlipay: false, isMobile: true }
    mocks.keepData = { wx_gzh_openid: "openid-1" }

    let resolveWait!: (res: WaitForOrderPaidResult) => void
    let capturedSignal: AbortSignal | undefined
    mocks.waitForOrderPaid.mockImplementationOnce((_orderId: string, signal?: AbortSignal) => {
      capturedSignal = signal
      return new Promise<WaitForOrderPaidResult>(resolve => { resolveWait = resolve })
    })

    const { pcData, onTapWxpayJSAPI } = mountPaymentContent()
    await flushMicrotasks()

    onTapWxpayJSAPI()
    await flushMicrotasks()
    expect(capturedSignal?.aborted).toBe(false)

    mocks.fetchOrder.mockResolvedValueOnce({
      code: "0000",
      data: { orderData: makeOrder("order-B") },
    })
    Object.assign(mocks.rr.route, { name: "payment", params: { order_id: "order-B" }, query: {} })
    await nextTick()
    await flushMicrotasks()

    expect(capturedSignal?.aborted).toBe(true)
    expect(pcData.od?.order_id).toBe("order-B")

    resolveWait({
      status: "paid",
      orderData: makeOrder("order-A", { orderStatus: "PAID", canPay: false }),
    })
    await flushMicrotasks()

    expect(pcData.od?.order_id).toBe("order-B")
    expect(pcData.od?.orderStatus).toBe("INIT")
    expect(mocks.rr.router.replace).not.toHaveBeenCalled()
  })

  it("guards the wx_gzh_oauth auto-pay path against leaving the page during confirmation", async () => {
    mocks.cha = { isWeChat: true, isAlipay: false, isMobile: true }
    mocks.onceData = { wxGzhOAuthState: "state-1" }
    mocks.getWxGzhOpenid.mockResolvedValueOnce("openid-oauth")
    mocks.rr.route = reactive({
      name: "payment",
      params: { order_id: "order-A" },
      query: { code: "oauth-code", state: "state-1" },
    }) as unknown as RouteAndLiuRouter["route"]

    let resolveWait!: (res: WaitForOrderPaidResult) => void
    let capturedSignal: AbortSignal | undefined
    mocks.waitForOrderPaid.mockImplementationOnce((_orderId: string, signal?: AbortSignal) => {
      capturedSignal = signal
      return new Promise<WaitForOrderPaidResult>(resolve => { resolveWait = resolve })
    })

    const { pcData } = mountPaymentContent()
    await flushMicrotasks(12)
    expect(mocks.waitForOrderPaid).toHaveBeenCalledWith("order-A", expect.any(AbortSignal))
    expect(capturedSignal?.aborted).toBe(false)

    // Clear the OAuth query-strip replace call so we only assert navigation after wait finishes.
    vi.mocked(mocks.rr.router.replace).mockClear()

    for(const fn of mocks.lifecycle.beforeUnmount) fn()
    expect(capturedSignal?.aborted).toBe(true)
    expect(mocks.hideLoading).toHaveBeenCalledOnce()

    resolveWait({
      status: "paid",
      orderData: makeOrder("order-A", { orderStatus: "PAID", canPay: false }),
    })
    await flushMicrotasks()

    expect(pcData.od?.orderStatus).toBe("INIT")
    expect(mocks.rr.router.replace).not.toHaveBeenCalled()
  })

  it("updates order and navigates to payment-success when staying on the same payment page", async () => {
    mocks.cha = { isWeChat: true, isAlipay: false, isMobile: true }
    mocks.keepData = { wx_gzh_openid: "openid-1" }

    const { pcData, onTapWxpayJSAPI } = mountPaymentContent()
    await flushMicrotasks()

    onTapWxpayJSAPI()
    await flushMicrotasks()

    expect(mocks.showLoading).toHaveBeenCalledOnce()
    expect(mocks.hideLoading).toHaveBeenCalledOnce()
    expect(pcData.od?.orderStatus).toBe("PAID")
    expect(mocks.rr.router.replace).toHaveBeenCalledWith({ name: "payment-success" })
  })
})

describe("Wxpay H5 QR popup stale page/order guards", () => {
  it("ignores a paid refresh result if the user leaves the payment page while fetching", async () => {
    mocks.showQRCodePopup.mockResolvedValueOnce({ resultType: "plz_check" })

    let resolveFetch!: (res: { code: string; data: { orderData: Res_OrderData } }) => void
    const { pcData, onTapWxpayH5 } = mountPaymentContent()
    await flushMicrotasks()
    expect(pcData.od?.order_id).toBe("order-A")

    mocks.fetchOrder.mockImplementationOnce(() => new Promise(resolve => { resolveFetch = resolve }))
    onTapWxpayH5()
    await flushMicrotasks()
    expect(resolveFetch).toBeDefined()

    Object.assign(mocks.rr.route, { name: "index", params: {}, query: {} })
    await nextTick()

    resolveFetch({
      code: "0000",
      data: { orderData: makeOrder("order-A", { orderStatus: "PAID", canPay: false }) },
    })
    await flushMicrotasks()

    expect(pcData.od?.orderStatus).toBe("INIT")
    expect(mocks.rr.router.replace).not.toHaveBeenCalled()
  })

  it("ignores a QR popup completion after switching to another order", async () => {
    let resolvePopup!: (res: { resultType: string }) => void
    mocks.showQRCodePopup.mockImplementationOnce(() => new Promise(resolve => { resolvePopup = resolve }))

    const { pcData, onTapWxpayH5 } = mountPaymentContent()
    await flushMicrotasks()
    mocks.fetchOrder.mockClear()

    onTapWxpayH5()
    await flushMicrotasks()
    expect(resolvePopup).toBeDefined()

    mocks.fetchOrder.mockResolvedValueOnce({
      code: "0000",
      data: { orderData: makeOrder("order-B") },
    })
    Object.assign(mocks.rr.route, { name: "payment", params: { order_id: "order-B" }, query: {} })
    await nextTick()
    await flushMicrotasks()
    expect(pcData.od?.order_id).toBe("order-B")
    mocks.fetchOrder.mockClear()

    resolvePopup({ resultType: "plz_check" })
    await flushMicrotasks()

    expect(mocks.fetchOrder).not.toHaveBeenCalled()
    expect(pcData.od?.order_id).toBe("order-B")
    expect(mocks.rr.router.replace).not.toHaveBeenCalled()
  })

  it("updates order and navigates to payment-success when still on the same payment order", async () => {
    mocks.showQRCodePopup.mockResolvedValueOnce({ resultType: "plz_check" })
    const { pcData, onTapWxpayH5 } = mountPaymentContent()
    await flushMicrotasks()

    mocks.fetchOrder.mockResolvedValueOnce({
      code: "0000",
      data: { orderData: makeOrder("order-A", { orderStatus: "PAID", canPay: false }) },
    })
    onTapWxpayH5()
    await flushMicrotasks()

    expect(pcData.od?.orderStatus).toBe("PAID")
    expect(mocks.rr.router.replace).toHaveBeenCalledWith({ name: "payment-success" })
  })
})

describe("OAuth and Alipay launch order-switch guards", () => {
  it("does not trigger wxpay JSAPI for order B if the user switches orders during OAuth", async () => {
    mocks.cha = { isWeChat: true, isAlipay: false, isMobile: true }
    mocks.onceData = { wxGzhOAuthState: "state-1" }
    mocks.rr.router.getStack = () => [{}, {}] as ReturnType<RouteAndLiuRouter["router"]["getStack"]>
    let resolveOpenid!: (openid: string) => void
    mocks.getWxGzhOpenid.mockImplementationOnce(() => new Promise<string>(resolve => { resolveOpenid = resolve }))
    mocks.rr.route = reactive({
      name: "payment",
      params: { order_id: "order-A" },
      query: { code: "oauth-code", state: "state-1" },
    }) as unknown as RouteAndLiuRouter["route"]

    const { pcData } = mountPaymentContent()
    await flushMicrotasks()
    expect(resolveOpenid).toBeDefined()

    mocks.fetchOrder.mockResolvedValueOnce({
      code: "0000",
      data: { orderData: makeOrder("order-B") },
    })
    Object.assign(mocks.rr.route, { name: "payment", params: { order_id: "order-B" }, query: {} })
    await nextTick()
    await flushMicrotasks()
    expect(pcData.od?.order_id).toBe("order-B")

    resolveOpenid("openid-oauth")
    await flushMicrotasks(10)

    expect(mocks.keepData.wx_gzh_openid).toBe("openid-oauth")
    expect(mocks.buyViaWxpayJSAPI).not.toHaveBeenCalled()
    expect(pcData.od?.order_id).toBe("order-B")
  })

  it("does not start Alipay polling for order B when order A's launch resolves late", async () => {
    vi.useFakeTimers()
    let resolveAlipay!: (started: boolean) => void
    mocks.buyViaAlipayWap.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveAlipay = resolve }))

    const { pcData, onTapAlipay } = mountPaymentContent()
    await flushMicrotasks()
    expect(pcData.od?.order_id).toBe("order-A")

    onTapAlipay()
    await flushMicrotasks()
    expect(resolveAlipay).toBeDefined()

    mocks.fetchOrder.mockResolvedValueOnce({
      code: "0000",
      data: { orderData: makeOrder("order-B") },
    })
    Object.assign(mocks.rr.route, { name: "payment", params: { order_id: "order-B" }, query: {} })
    await nextTick()
    await flushMicrotasks()
    mocks.fetchOrder.mockClear()

    resolveAlipay(true)
    await flushMicrotasks()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(mocks.fetchOrder).not.toHaveBeenCalled()
    expect(pcData.od?.order_id).toBe("order-B")
  })

  it("reloads the same order when returning after leaving mid-load under keep-alive", async () => {
    let resolveFirstFetch!: (res: { code: string; data: { orderData: Res_OrderData } }) => void
    mocks.fetchOrder.mockImplementationOnce(() => new Promise(resolve => { resolveFirstFetch = resolve }))

    const { pcData } = mountPaymentContent()
    await flushMicrotasks()
    expect(pcData.state).toBe(pageStates.LOADING)
    expect(resolveFirstFetch).toBeDefined()

    // Leave payment page before initial fetch completes.
    Object.assign(mocks.rr.route, { name: "index", params: {}, query: {} })
    await nextTick()

    // Late response is discarded while off-page.
    resolveFirstFetch({
      code: "0000",
      data: { orderData: makeOrder("order-A") },
    })
    await flushMicrotasks()
    expect(pcData.state).toBe(pageStates.LOADING)
    expect(pcData.od).toBeUndefined()

    // Return to the same order: should reload instead of staying stuck in LOADING.
    mocks.fetchOrder.mockResolvedValueOnce({
      code: "0000",
      data: { orderData: makeOrder("order-A") },
    })
    Object.assign(mocks.rr.route, { name: "payment", params: { order_id: "order-A" }, query: {} })
    await nextTick()
    await flushMicrotasks()

    expect(pcData.state).toBe(pageStates.OK)
    expect(pcData.od?.order_id).toBe("order-A")
    expect(mocks.fetchOrder).toHaveBeenCalledTimes(2)
  })
})

import {
  inject,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  reactive,
  ref,
  watch,
} from "vue";
import { type RouteAndLiuRouter, useRouteAndLiuRouter } from "~/routes/liu-router";
import liuEnv from "~/utils/liu-env";
import type { PcData } from "./types";
import { pageStates } from "~/utils/atom";
import { useNetworkStore } from "~/hooks/stores/useNetworkStore";
import type { Res_OrderData } from "~/requests/req-types";
import liuApi from "~/utils/liu-api";
import localCache from "~/utils/system/local-cache";
import { deviceChaKey } from "~/utils/provide-keys";
import valTool from "~/utils/basic/val-tool";
import {
  useDocumentVisibility,
  useThrottleFn,
  useWindowFocus,
} from "~/hooks/useVueUse";
import cui from "~/components/custom-ui";
import { 
  buyViaAlipayWap,
  buyViaWxpayJSAPI, 
  clearPendingAlipayPayment,
  getWxGzhOpenid, 
  isPendingAlipayPayment,
  preloadAlipayWap, 
  redirectForWxGzhOpenid,
  waitForOrderPaid,
} from "../../../utils/pay-tools";
import { fetchOrder } from "~/requests/shared";
import time from "~/utils/basic/time";

const ALIPAY_STATUS_POLL_INTERVAL = 2 * time.SECOND
const ALIPAY_STATUS_POLL_MAX_TIMES = 15

export function usePaymentContent() {
  const rr = useRouteAndLiuRouter()
  const hasBackend = liuEnv.hasBackend()
  const pcData = reactive<PcData>({
    state: hasBackend ? pageStates.LOADING : pageStates.NEED_BACKEND,
  })
  const alipayPaying = ref(false)
  const visibility = useDocumentVisibility()
  const focused = useWindowFocus()
  let alipayPollTimeout: ReturnType<typeof setTimeout> | undefined
  let alipayPollRun = 0
  let alipayPollTimes = 0
  let alipayPollActive = false
  let alipayPollInFlight = false
  let lastAlipayErrorState: PcData["state"] = pageStates.NETWORK_ERR
  let wxpayWaitRun = 0
  let wxpayWaitController: AbortController | undefined

  const isCurrentPaymentOrder = (order_id: string) => {
    return pcData.order_id === order_id
      && rr.route.name === "payment"
      && rr.route.params.order_id === order_id
  }

  const invalidateWxpayWait = () => {
    wxpayWaitRun++
    if(wxpayWaitController) {
      wxpayWaitController.abort()
      wxpayWaitController = undefined
      cui.hideLoading()
    }
  }

  const confirmWxpayOrder = async (order_id: string, expectedRun: number) => {
    if(expectedRun !== wxpayWaitRun || !isCurrentPaymentOrder(order_id)) return
    invalidateWxpayWait()
    const run = wxpayWaitRun
    const controller = new AbortController()
    wxpayWaitController = controller
    cui.showLoading({ title_key: "payment.paying" })
    try {
      const result = await waitForOrderPaid(order_id, controller.signal)
      if(wxpayWaitController === controller) {
        wxpayWaitController = undefined
        cui.hideLoading()
      }
      if(run !== wxpayWaitRun || controller.signal.aborted || !isCurrentPaymentOrder(order_id)) {
        return
      }
      if(result.orderData) {
        pcData.state = pageStates.OK
        setNewOrderData(pcData, result.orderData)
      }
      if(result.status === "paid") {
        await rr.router.replace({ name: "payment-success" })
      }
    }
    finally {
      if(wxpayWaitController === controller) {
        wxpayWaitController = undefined
        cui.hideLoading()
      }
    }
  }

  const wxpayGuard: WxpayTaskGuard = {
    getRun: () => wxpayWaitRun,
    isTaskValid: (order_id: string, expectedRun: number) => (
      expectedRun === wxpayWaitRun && isCurrentPaymentOrder(order_id)
    ),
    confirmPaid: confirmWxpayOrder,
  }

  const stopAlipayStatusPolling = () => {
    alipayPollRun++
    alipayPollTimes = 0
    alipayPollActive = false
    lastAlipayErrorState = pageStates.NETWORK_ERR
    if(alipayPollTimeout) {
      clearTimeout(alipayPollTimeout)
      alipayPollTimeout = undefined
    }
  }

  const checkAlipayOrder = async (run: number) => {
    const order_id = pcData.order_id
    if(!order_id || !alipayPaying.value || run !== alipayPollRun || !isCurrentPaymentOrder(order_id)) return true

    const nStore = useNetworkStore()
    if(nStore.level < 1) {
      lastAlipayErrorState = pageStates.NETWORK_ERR
      return false
    }

    let res: Awaited<ReturnType<typeof fetchOrder>>
    try {
      res = await fetchOrder(order_id)
    }
    catch(err) {
      console.warn("failed to check Alipay order status", err)
      lastAlipayErrorState = pageStates.NETWORK_ERR
      return false
    }
    if(run !== alipayPollRun || !isCurrentPaymentOrder(order_id)) return true

    const orderData = res.data?.orderData
    if(res.code === "0000" && orderData) {
      pcData.state = pageStates.OK
      setNewOrderData(pcData, orderData)

      if(orderData.orderStatus === "PAID") {
        alipayPaying.value = false
        clearPendingAlipayPayment()
        stopAlipayStatusPolling()
        await rr.router.replace({ name: "payment-success" })
        return true
      }

      if(orderData.orderStatus === "CLOSED" || orderData.canPay === false) {
        alipayPaying.value = false
        clearPendingAlipayPayment()
        stopAlipayStatusPolling()
        return true
      }

      return false
    }

    lastAlipayErrorState = getOrderErrorState(res.code)
    if(res.code === "E4003" || res.code === "E4004") {
      pcData.state = lastAlipayErrorState
      resetOrderData(pcData)
      alipayPaying.value = false
      if(res.code === "E4004") clearPendingAlipayPayment()
      stopAlipayStatusPolling()
      return true
    }

    return false
  }

  const startAlipayStatusPolling = (delayFirstCheck = false) => {
    if(!alipayPaying.value || visibility.value !== "visible") return
    if(rr.route.name !== "payment" || rr.route.params.order_id !== pcData.order_id) return
    if(alipayPollActive || alipayPollInFlight) return

    alipayPollActive = true
    alipayPollTimes = 0
    lastAlipayErrorState = pageStates.NETWORK_ERR
    const run = alipayPollRun

    const poll = async () => {
      if(run !== alipayPollRun || !alipayPaying.value) return
      alipayPollInFlight = true
      alipayPollTimes++
      try {
        const isDone = await checkAlipayOrder(run)
        if(isDone || run !== alipayPollRun || !alipayPaying.value) return
        if(alipayPollTimes >= ALIPAY_STATUS_POLL_MAX_TIMES) {
          alipayPollActive = false
          if(pcData.state === pageStates.LOADING && pcData.order_id && isCurrentPaymentOrder(pcData.order_id)) {
            pcData.state = lastAlipayErrorState
            resetOrderData(pcData)
          }
          return
        }

        alipayPollTimeout = setTimeout(poll, ALIPAY_STATUS_POLL_INTERVAL)
      }
      finally {
        alipayPollInFlight = false
        // A visibility/route change may have invalidated this request. Resume
        // only after it finishes, so multiple lifecycle events cannot overlap it.
        if(run !== alipayPollRun) handlePageVisible()
      }
    }

    if(delayFirstCheck) {
      alipayPollTimeout = setTimeout(poll, ALIPAY_STATUS_POLL_INTERVAL)
    }
    else poll()
  }

  const handlePageVisible = () => {
    if(visibility.value === "visible" && alipayPaying.value) {
      startAlipayStatusPolling()
    }
  }

  const onPageShow = () => handlePageVisible()

  watch([visibility, focused], (
    [newVisibility, newFocused],
    [oldVisibility, oldFocused],
  ) => {
    const becameVisible = newVisibility === "visible" && oldVisibility === "hidden"
    const regainedFocus = newFocused && !oldFocused
    if(becameVisible || regainedFocus) handlePageVisible()
    if(newVisibility === "hidden") {
      stopAlipayStatusPolling()
    }
  })

  onMounted(() => {
    window.addEventListener("pageshow", onPageShow)
  })
  onActivated(() => handlePageVisible())
  onDeactivated(() => {
    stopAlipayStatusPolling()
    invalidateWxpayWait()
  })
  onBeforeUnmount(() => {
    window.removeEventListener("pageshow", onPageShow)
    stopAlipayStatusPolling()
    invalidateWxpayWait()
  })

  const cha = inject(deviceChaKey)
  initPaymentContent(
    pcData,
    rr,
    (order_id) => {
      alipayPaying.value = false
      stopAlipayStatusPolling()
      invalidateWxpayWait()
      if(isPendingAlipayPayment(order_id)) {
        alipayPaying.value = true
        startAlipayStatusPolling()
      }
      return alipayPaying.value
    },
    () => {
      stopAlipayStatusPolling()
      invalidateWxpayWait()
      if(!alipayPaying.value && pcData.state === pageStates.LOADING) {
        pcData.order_id = undefined
      }
    },
    wxpayGuard,
  )

  const onTapWxpayJSAPI = useThrottleFn(() => {
    whenTapWxpayJSAPI(pcData, wxpayGuard)
  }, 1000)

  const onTapAlipay = useThrottleFn(() => {
    whenTapAlipay(pcData, rr, wxpayGuard, (isPaying) => {
      alipayPaying.value = isPaying
      if(isPaying) startAlipayStatusPolling(true)
      else stopAlipayStatusPolling()
    })
  }, 1000)

  const onTapWxpayH5 = useThrottleFn(() => {
    whenTapWxpayH5(pcData, rr, wxpayGuard)
  }, 1000)

  const onTapViewBenefits = () => {
    const content = pcData.od?.desc
    if(!content) return
    cui.showModal({
      title: pcData.od?.title,
      content,
      alignment: "left",
      showCancel: false,
    })
  }

  return {
    pcData,
    cha,
    onTapAlipay,
    onTapWxpayJSAPI,
    onTapWxpayH5,
    onTapViewBenefits,
  }
}

async function whenTapAlipay(
  pcData: PcData,
  rr: RouteAndLiuRouter,
  wxpayGuard: WxpayTaskGuard,
  onPayingChanged: (isPaying: boolean) => void,
) {
  // 1. check if we can pay
  const od = pcData.od
  if(!od) return
  if(!od.canPay) {
    showCannotPayTip()
    return
  }

  // 2. invoke pay-tool
  const order_id = od.order_id
  const run = wxpayGuard.getRun()
  const isStarted = await buyViaAlipayWap(order_id, rr, "payment")
  if(!wxpayGuard.isTaskValid(order_id, run)) return
  onPayingChanged(isStarted)
}

async function whenTapWxpayH5(
  pcData: PcData,
  rr: RouteAndLiuRouter,
  wxpayGuard: WxpayTaskGuard,
) {
  // 1. check if we can pay
  const od = pcData.od
  if(!od) return
  if(!od.canPay) {
    showCannotPayTip()
    return
  }

  // 2. use wxpay H5 but use popup for now
  const order_id = od.order_id
  const run = wxpayGuard.getRun()
  const res2 = await cui.showQRCodePopup({ bindType: "one_off_pay", order_id })
  if(res2.resultType !== "plz_check" || !wxpayGuard.isTaskValid(order_id, run)) return

  // 3. Refresh once after the QR popup has detected a completed/expired order.
  const res3 = await fetchOrder(order_id)
  if(!wxpayGuard.isTaskValid(order_id, run)) return
  const orderData = res3.data?.orderData
  if(!orderData) return
  pcData.state = pageStates.OK
  setNewOrderData(pcData, orderData)
  if(orderData.orderStatus === "PAID") {
    await rr.router.replace({ name: "payment-success" })
  }
}

interface WxpayTaskGuard {
  getRun: () => number
  isTaskValid: (order_id: string, expectedRun: number) => boolean
  confirmPaid: (order_id: string, expectedRun: number) => Promise<void>
}

function getOrderErrorState(code?: string) {
  if(code === "E4003") return pageStates.NO_AUTH
  if(code === "E4004") return pageStates.NO_DATA
  return pageStates.NETWORK_ERR
}

async function whenTapWxpayJSAPI(
  pcData: PcData,
  wxpayGuard: WxpayTaskGuard,
) {
  // 1. check if we can pay
  const od = pcData.od
  if(!od) return
  if(!od.canPay) {
    showCannotPayTip()
    return
  }

  // 2. redirect to login page if no wx_gzh_openid
  const wx_gzh_openid = pcData.wx_gzh_openid
  const order_id = od.order_id
  if(!wx_gzh_openid) {
    redirectForWxGzhOpenid(order_id)
    return
  }

  // 3. buy via wxpay
  const run = wxpayGuard.getRun()
  const res3 = await buyViaWxpayJSAPI(order_id, wx_gzh_openid)
  if(res3) {
    await wxpayGuard.confirmPaid(order_id, run)
  }
}


function showCannotPayTip() {
  cui.showModal({
    title_key: "payment.cannot_pay",
    content_key: "payment.cannot_pay_tip",
    showCancel: false,
  })
}


function initPaymentContent(
  pcData: PcData,
  rr: RouteAndLiuRouter,
  onOrderChanged: (order_id: string) => boolean,
  onLeavePayment: () => void,
  wxpayGuard: WxpayTaskGuard,
) {
  if(pcData.state === pageStates.NEED_BACKEND) return
  watch(rr.route, (newV) => {
    if(newV.name !== "payment") {
      onLeavePayment()
      return
    }

    // 1. get & set order_id
    const { order_id } = newV.params
    if(!valTool.isStringWithVal(order_id)) {
      onLeavePayment()
      return
    }
    if(pcData.order_id === order_id) return
    pcData.order_id = order_id
    pcData.od = undefined
    pcData.state = pageStates.LOADING
    if(onOrderChanged(order_id)) return

    // 2.1 check out code from wx gzh oAuth
    const { code } = newV.query
    const cha = liuApi.getCharacteristic()
    if(valTool.isStringWithVal(code)) {
      if(cha.isWeChat) {
        loginWithWxGzhOAuthCode(pcData, rr, order_id, wxpayGuard)
        return
      }
    }

    // 2.2 If 
    //   1. we're in WeChat App and mobile
    //   2. we have logged in
    //   3. keepData does not have wx_gzh_openid
    //   4. only one page in the stack
    //     then redirect to wechat oAuth page
    if(cha.isWeChat && cha.isMobile) {
      const keepData = localCache.getKeepData()
      const openid = keepData.wx_gzh_openid
      if(openid) {
        pcData.wx_gzh_openid = openid
      }

      const hasLogin = localCache.hasLoginWithBackend()
      const stack = rr.router.getStack()
      if(hasLogin && stack.length <= 1 && !openid) {
        console.warn("redirect to wechat oAuth page........")
        redirectForWxGzhOpenid(order_id)
        return
      }
    }

    // 3. fallback to fetch order data
    fetchOrderData(pcData, rr, order_id, undefined, wxpayGuard)
    
  }, { immediate: true })
}

async function loginWithWxGzhOAuthCode(
  pcData: PcData,
  rr: RouteAndLiuRouter,
  order_id: string,
  wxpayGuard: WxpayTaskGuard,
) {

  // 1. get query
  const qry = rr.route.query
  const { code, state } = qry
  if(!code || !state) {
    console.warn("WeChat 授权失败.......")
    return
  }

  if(!valTool.isStringWithVal(code)) return
  if(!valTool.isStringWithVal(state)) return

  // 2. check out state
  const onceData = localCache.getOnceData()
  const oldState = onceData.wxGzhOAuthState
  if(oldState !== state) {
    console.warn("state & oldState not match!")
    console.log("oldState: ", oldState)
    console.log(" ")
    return
  }

  // 3. clear query
  const param3 = rr.route.params
  const name3 = rr.route.name
  rr.router.replace({ name: name3, params: param3 })

  // 4. get wx_gzh_openid
  const run = wxpayGuard.getRun()
  const res4 = await getWxGzhOpenid(code, state)
  if(res4) {
    localCache.setKeepData("wx_gzh_openid", res4)
    if(!wxpayGuard.isTaskValid(order_id, run)) return
    pcData.wx_gzh_openid = res4
    fetchOrderData(pcData, rr, order_id, { fr: "wx_gzh_oauth", run }, wxpayGuard)
    return
  }

  console.warn("get wx_gzh_openid failed!")
  console.log(res4)
}


interface FetchOrderDataOpt {
  fr?: "wx_gzh_oauth"
  run?: number
}

async function fetchOrderData(
  pcData: PcData,
  rr: RouteAndLiuRouter,
  order_id: string,
  opt?: FetchOrderDataOpt,
  wxpayGuard?: WxpayTaskGuard,
) {
  // 1. get params
  if(!order_id) return

  // 2. checking out network
  const nStore = useNetworkStore()
  if(nStore.level < 1) {
    pcData.state = pageStates.NETWORK_ERR
    return
  }

  // 3. fetch
  const res3 = await fetchOrder(order_id)
  if(opt?.run !== undefined && wxpayGuard) {
    if(!wxpayGuard.isTaskValid(order_id, opt.run)) return
  }
  else if(pcData.order_id !== order_id || rr.route.name !== "payment" || rr.route.params.order_id !== order_id) {
    return
  }
  
  // 4. handle data
  const { code: code4, data: data4 } = res3
  if(code4 === "0000") {
    pcData.state = pageStates.OK
  }
  else {
    pcData.state = getOrderErrorState(code4)
  }
  if(!data4) {
    resetOrderData(pcData)
    return
  }
  setNewOrderData(pcData, data4.orderData)


  // 5. pay via wxpay
  const { wx_gzh_openid } = pcData
  if(opt?.fr === "wx_gzh_oauth" && wx_gzh_openid && wxpayGuard) {
    const run = opt.run ?? wxpayGuard.getRun()
    if(!wxpayGuard.isTaskValid(order_id, run)) return
    const res5 = await buyViaWxpayJSAPI(order_id, wx_gzh_openid)
    if(!res5) return
    await wxpayGuard.confirmPaid(order_id, run)
    return
  }

  // 6. preload alipay wap if the user is in Alipay App
  const cha = liuApi.getCharacteristic()
  if(cha.isAlipay && cha.isMobile) {
    preloadAlipayWap(order_id)
    return
  }
  
}

function setNewOrderData(
  pcData: PcData,
  od: Res_OrderData,
) {
  pcData.od = od
  if(od.orderAmount) {
    pcData.order_amount_txt = (od.orderAmount / 100).toFixed(2)
  }
}

function resetOrderData(
  pcData: PcData,
) {
  // pcData.od = undefined
  pcData.order_amount_txt = undefined

}

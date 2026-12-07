import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import axios, { AxiosError, type AxiosAdapter } from "axios"

mock.module("@lafjs/cloud", () => ({ default: { database: () => ({ command: {} }) } }))
mock.module("@/secret-config", () => ({
  wxpay_apiclient_serial_no: "",
  wxpay_apiclient_key: "",
  alipay_cfg: {},
}))
const { Palette } = await import("../cloud-functions/ai-shared")

const env = process.env
const keys = [
  "LIU_MINIMAX_API_KEY", "LIU_MINIMAX_IMAGE_REGION", "LIU_MINIMAX_IMAGE_GENERATION_MODEL",
] as const
const original = keys.map(key => env[key])
const originalAdapter = axios.defaults.adapter

beforeEach(() => {
  env.LIU_MINIMAX_API_KEY = "test-key"
  env.LIU_MINIMAX_IMAGE_REGION = "global"
  delete env.LIU_MINIMAX_IMAGE_GENERATION_MODEL
})

afterEach(() => {
  axios.defaults.adapter = originalAdapter
  keys.forEach((key, index) => {
    if (original[index] === undefined) delete env[key]
    else env[key] = original[index]
  })
})

const prompt = "A lake at dawn"

test.each([
  ["global", "square", "MiniMax-H3-Image", "https://api.minimax.io", "1024x1024"],
  ["cn", "portrait", "MiniMax-H3-Image-Highspeed", "https://api.minimax.cn", "896x1344"],
] as const)("draws a %s image through Palette.run", async (region, shape, model, base, size) => {
  env.LIU_MINIMAX_IMAGE_REGION = region
  if (region === "cn") env.LIU_MINIMAX_IMAGE_GENERATION_MODEL = model
  const image = { url: "https://example.com/lake.jpg", revised_prompt: "A sunlit lake", size }
  const data = { data: [image], output_format: "jpeg", request_id: "test-request" }
  const adapter = mock<AxiosAdapter>(async config => ({
    data, status: 200, statusText: "OK", headers: {}, config,
  }))
  axios.defaults.adapter = adapter

  const result = await Palette.run(prompt, shape)
  expect(adapter).toHaveBeenCalledTimes(1)
  const [config] = adapter.mock.calls[0]
  expect(config.url).toBe(base + "/v1/images/generations")
  expect(config.method).toBe("post")
  expect(config.headers.get("Authorization")).toBe("Bearer test-key")
  expect(config.timeout).toBeGreaterThanOrEqual(600_000)
  expect(config.maxRedirects).toBe(0)
  expect(JSON.parse(config.data)).toEqual({ model, prompt, size, response_format: "url" })
  expect(result).toMatchObject({ url: image.url, prompt: image.revised_prompt, model, originalResult: data })
  expect(result!.duration).toBeGreaterThanOrEqual(0)
})

test("uses the successful item from a mixed image response", async () => {
  const data = { data: [
    { error: { code: "1027", message: "Image withheld" } },
    { url: "https://example.com/lake.jpg" },
  ] }
  axios.defaults.adapter = async config => ({ data, status: 200, statusText: "OK", headers: {}, config })
  expect(await Palette.run(prompt, "square")).toMatchObject({ prompt, url: data.data[1].url })
})

test("handles an image-level failure in a successful HTTP response", async () => {
  const adapter = mock<AxiosAdapter>(async config => ({
    data: { data: [{ error: { code: "1027", message: "Image withheld" } }] },
    status: 200, statusText: "OK", headers: {}, config,
  }))
  axios.defaults.adapter = adapter
  expect(await Palette.run(prompt, "square")).toBeUndefined()
  expect(adapter).toHaveBeenCalledTimes(1)
})

test("does not retry a failed generation", async () => {
  const adapter = mock<AxiosAdapter>(async config => {
    throw new AxiosError("Unprocessable Entity", "ERR_BAD_REQUEST", config, undefined, {
      data: {
        type: "error",
        error: { type: "unprocessable_entity_error", message: "Image withheld (1027)", http_code: "422" },
        request_id: "test-request",
      },
      status: 422, statusText: "Unprocessable Entity", headers: {}, config,
    })
  })
  axios.defaults.adapter = adapter
  expect(await Palette.run(prompt, "portrait")).toBeUndefined()
  expect(adapter).toHaveBeenCalledTimes(1)
})

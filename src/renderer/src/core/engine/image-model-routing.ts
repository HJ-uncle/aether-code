import { isImageHostId, isImageModel, type ModelIdentity } from '../../../../shared/model-kind'

export const gatewayModelKey = (gateway: string, model: string): string => `${gateway}\0${model}`

export const imageProtocolOptions = [
  { value: 'images', label: '图像接口（Images API）' },
  { value: 'responses', label: 'Responses 出图工具' }
]

export function imageHostProblem(modelId: string, host: unknown, sameGateway: readonly ModelIdentity[] = []): string | null {
  if (host == null) return null
  if (host === '') return '请填写此网关支持出图工具的对话模型 ID。'
  if (!isImageHostId(host)) return '调用模型 ID 最长 256 个字符，不能包含空白或控制字符。'
  if (host === modelId || sameGateway.some(model => model.modelId === host && isImageModel(model))) {
    return '调用模型必须是对话模型，不能填写图像生成模型的 ID。'
  }
  return null
}

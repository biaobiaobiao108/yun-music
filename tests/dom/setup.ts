import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof document === 'undefined') {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  })
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
}

export {}

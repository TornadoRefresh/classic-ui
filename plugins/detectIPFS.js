/* eslint-disable no-console */
export default ({ store, isHMR, app }, inject) => {
  inject('isLoadedFromIPFS', main)
}
function main() {
  const whiteListedDomains = ['tornadocash.eth.link', 'tornadocash.eth.limo']

  const IPFS_GATEWAY_REGEXP = /.ipfs./
  const IPFS_LOCAL_REGEXP = /.ipfs.localhost:/
  const IPFS_SOP_GATEWAY_REGEXP = /^\/(ipfs|ipns)\//

  // The origin of a path gateway is shared by all sites that are opened through it
  const isPathGateway = IPFS_SOP_GATEWAY_REGEXP.test(window.location.pathname)

  if (
    !isPathGateway &&
    (IPFS_LOCAL_REGEXP.test(window.location.host) || whiteListedDomains.includes(window.location.host))
  ) {
    return false
  } else if (isPathGateway || IPFS_GATEWAY_REGEXP.test(window.location.host)) {
    console.warn('The page has been loaded from an IPFS gateway. LocalStorage is disabled')
    return true
  }

  return false
}

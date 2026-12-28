/* eslint-disable no-console */
import { createHash } from 'crypto'
import zlib from 'zlib'
import axios from 'axios'
import Web3 from 'web3'

import { detectMob } from '@/utils'

const { APP_ENS_NAME = 'tornadocash.eth' } = process.env

// SHA-256 of the files used for proofs. They can come from public gateways, and the circuit contains code
const FILE_HASHES = {
  'tornado.json.gz': '29a1cc5303d995168f450402b1b2bf65d7e4b54811289b1f2b7a337aab61a8fb',
  'tornadoProvingKey.bin.gz': '6b8874fcf0400ad39683aadf7828f331a8ef0c651a8171404dc8fa2bcb190d3b'
}

const groth16 = require('@tornado/websnark/src/groth16')

function buildGroth16() {
  const isMobile = detectMob()
  const wasmMemory = isMobile ? 1000 : 2000
  return groth16({ wasmInitialMemory: wasmMemory })
}

function getEns() {
  const { url } = window.$nuxt.$store.getters['settings/getRpc'](1)
  const provider = new Web3(url)

  return provider.eth.ens
}

async function getTornadoKeys(getProgress) {
  try {
    const keys = await Promise.all([
      download({ name: 'tornado.json.gz', contentType: 'string' }),
      download({ name: 'tornadoProvingKey.bin.gz', contentType: 'arraybuffer', getProgress })
    ])

    return { circuit: JSON.parse(keys[0]), provingKey: keys[1].buffer }
  } catch (err) {
    console.log('ERR', err)
    throw err
  }
}

async function getIPFSIdFromENS(ensName) {
  try {
    const ensInterface = getEns()
    const { decoded } = await ensInterface.getContenthash(ensName)

    return decoded
  } catch (err) {
    throw new Error(err)
  }
}

async function fetchFile({ url, name, getProgress, id, retryAttempt = 0 }) {
  try {
    const response = await axios.get(`${url}/${name}`, {
      responseType: 'blob',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      onDownloadProgress: (progressEvent) => {
        if (typeof getProgress === 'function') {
          const progress = Math.round((progressEvent.loaded * 100) / 9626311)
          getProgress(progress)
        }
      }
    })
    const buffer = Buffer.from(await response.data.arrayBuffer())

    if (
      FILE_HASHES[name] &&
      createHash('sha256')
        .update(buffer)
        .digest('hex') !== FILE_HASHES[name]
    ) {
      throw new Error(`${url}/${name} is not the expected file`)
    }

    return buffer
  } catch (err) {
    // Public gateways get only the files that are checked: the names of the other ones tell which pool is used
    if (retryAttempt > 0 && !FILE_HASHES[name]) {
      throw err
    }
    if (retryAttempt > 0 && !id) {
      id = await getIPFSIdFromENS(APP_ENS_NAME)
    }
    const knownResources = [
      url,
      `https://ipfs.io/ipfs/${id}`,
      `https://dweb.link/ipfs/${id}`,
      `https://gateway.pinata.cloud/ipfs/${id}`
    ]

    if (retryAttempt < knownResources.length) {
      const fallbackUrl = knownResources[retryAttempt]
      retryAttempt++

      const buffer = await fetchFile({ name, getProgress, retryAttempt, id, url: fallbackUrl })

      return buffer
    }
    throw err
  }
}
/**
 * Function to download
 * @param {*} name filename
 * @param {'base64'|'string'|'binarystring'|'text'|'blob'|'uint8array'|'arraybuffer'|'array'|'nodebuffer'} contentType type of the content.
 * @param getProgress function
 */
async function download({ name, contentType, getProgress, eventName = 'events' }) {
  try {
    // eslint-disable-next-line no-undef
    const prefix = __webpack_public_path__.slice(0, -7)
    const buffer = await fetchFile({ getProgress, url: prefix, name })
    const content = zlib.inflateSync(buffer)

    return content
  } catch (err) {
    throw err
  }
}

export { getTornadoKeys, buildGroth16, download }

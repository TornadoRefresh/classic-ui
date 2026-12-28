import { MerkleTree, PartialMerkleTree } from '@tornado/fixed-merkle-tree'

import { trees } from '@/constants'
import { download } from '@/store/snark'
import networkConfig from '@/networkConfig'
import { mimc } from '@/services'

const supportedCaches = ['1', '56', '100', '137']

class MerkleTreeService {
  constructor({ netId, amount, currency, commitment, instanceName }) {
    this.netId = netId
    this.amount = amount
    this.currency = currency
    this.commitment = commitment
    this.instanceName = instanceName

    this.idb = window.$nuxt.$indexedDB(netId)
  }

  getFileName(partNumber = trees.PARTS_COUNT) {
    return `trees/deposits_${this.netId}_${this.currency}_${this.amount}_slice${partNumber}.json.gz`
  }

  createTree({ events }) {
    const { merkleTreeHeight, emptyElement } = networkConfig[`netId${this.netId}`]

    return new MerkleTree(merkleTreeHeight, events, {
      zeroElement: emptyElement,
      hashFunction: mimc.hash
    })
  }

  async downloadEdge(name) {
    const slicedEdge = await download({
      name,
      eventName: 'trees',
      contentType: 'string'
    })

    if (!slicedEdge) {
      throw new Error('Cant download file')
    }

    return JSON.parse(slicedEdge)
  }

  createPartialTree({ edge, elements }) {
    const { emptyElement } = networkConfig[`netId${this.netId}`]

    return new PartialMerkleTree(trees.LEVELS, edge, elements, {
      zeroElement: emptyElement,
      hashFunction: mimc.hash
    })
  }

  // Always all parts: a host that is asked for one of them learns where the note is
  downloadSlices() {
    const partNumbers = Array.from({ length: trees.PARTS_COUNT }, (_, i) => i + 1)
    return Promise.all(partNumbers.map((part) => this.downloadEdge(this.getFileName(part))))
  }

  // Adds the parts before the tree, back to the one with the commitment
  extendTree(tree, slices) {
    const { edgeIndex } = tree
    const first = slices.find(({ elements }) => elements.includes(this.commitment))

    if (first && first.edge.edgeIndex < edgeIndex) {
      const elements = slices.flatMap(({ elements }) => elements)
      tree.shiftEdge(first.edge, elements.slice(first.edge.edgeIndex, edgeIndex))
    }

    return tree
  }

  async getTreeFromCache() {
    try {
      const slices = await this.downloadSlices()

      return this.extendTree(this.createPartialTree(slices[slices.length - 1]), slices)
    } catch (err) {
      return undefined
    }
  }

  async getTreeFromDB() {
    try {
      const stringifyCachedTree = await this.idb.getAll({
        storeName: `stringify_tree_${this.instanceName}`
      })

      if (!stringifyCachedTree || !stringifyCachedTree.length) {
        return undefined
      }

      const [{ tree }] = stringifyCachedTree
      const parsedTree = JSON.parse(tree)
      const isPartial = '_edgeLeaf' in parsedTree

      const savedTree = isPartial
        ? PartialMerkleTree.deserialize(parsedTree, mimc.hash)
        : MerkleTree.deserialize(parsedTree, mimc.hash)

      const index = savedTree.indexOf(this.commitment)

      if (isPartial && savedTree.edgeIndex !== 0 && index === -1) {
        return this.extendTree(savedTree, await this.downloadSlices())
      }

      return savedTree
    } catch (err) {
      return undefined
    }
  }

  async getTree() {
    const { nativeCurrency } = networkConfig[`netId${this.netId}`]
    const hasCache = supportedCaches.includes(this.netId.toString()) && this.currency === nativeCurrency

    let cachedTree = await this.getTreeFromDB()

    if (!cachedTree && hasCache) {
      cachedTree = await this.getTreeFromCache()
    }
    return cachedTree
  }

  // A wrong tree or event would be used again
  async clearCache() {
    try {
      await this.idb.clearStore({ storeName: `stringify_tree_${this.instanceName}` })
      await this.idb.clearStore({ storeName: `deposits_${this.instanceName}` })
    } catch (err) {
      console.error('clearCache has error:', err.message)
    }
  }

  async saveTree({ tree }) {
    try {
      await this.idb.putItem({
        storeName: `stringify_tree_${this.instanceName}`,
        data: {
          hashTree: '1', // need for replace tree
          tree: tree.toString()
        },
        key: 'hashTree'
      })
    } catch (err) {
      console.error('saveCachedTree has error:', err.message)
    }
  }
}

class TreesFactory {
  // Not shared: the service looks for the commitment of one note
  getService = (payload) => new MerkleTreeService(payload)
}

export const treesInterface = new TreesFactory()

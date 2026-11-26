class Asset {
    /**
     * @param {string} name - asset name
     */
    constructor(name) {
        if (!name)
            throw new Error('Asset name is required')
        this.name = name
    }

    /**
     * @type {string}
     * @readonly
     */
    name
}

module.exports = Asset

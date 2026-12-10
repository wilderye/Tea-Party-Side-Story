import { createResilientPlayStorage } from '../../play-storage.js';

export function createTtStorage(options = {}) {
    return createResilientPlayStorage(options);
}

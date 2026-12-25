// Keep the active program across renderer reloads without the Web Storage size limit.
const database = new Promise((resolve, reject) => {
    const open = indexedDB.open('AstriCut', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('programs');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
});

export async function loadProgram() {
    const db = await database;
    return new Promise((resolve, reject) => {
        const read = db
            .transaction('programs')
            .objectStore('programs')
            .get('active');
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
    });
}

export async function saveProgram(file) {
    const db = await database;
    return new Promise((resolve, reject) => {
        const transaction = db.transaction('programs', 'readwrite');
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
        transaction.objectStore('programs').put(file, 'active');
    });
}

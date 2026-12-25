// What a saved quote version says the job is made of.
//
// A quote the app built carries its lines in `snapshot.quote.items`. A quote
// that was uploaded as a PDF (`snapshot.kind === "uploaded_quote"`) has no
// lines of its own — the PDF is what the customer sees — so the products that
// go with it are kept beside it, in `snapshot.materials`, when it is saved.
// Product Allocation builds the job's materials list from whichever it finds.

/** The version's product lines: the quote's own, else the ones kept with an uploaded PDF. */
export const snapshotItems = (snapshot) => {
    for (const list of [snapshot?.quote?.items, snapshot?.items, snapshot?.materials]) {
        if (Array.isArray(list) && list.length) return list;
    }
    return [];
};

/** An uploaded PDF quote that has no product lines of its own to build a materials list from. */
export const isBareUpload = (snapshot) => snapshot?.kind === "uploaded_quote" && snapshotItems(snapshot).length === 0;

/*
GPA scale engine, shared by the popup editors and the dashboard calculator.

A "scale" is an ordered list of grades. Stored shape stays the one themes already export
(`{ "A": { cutoff: 93, gpa: 4 }, ... }`) so nothing needs migrating; a grade gains an
optional `ignored` flag for marks that count as a grade but carry no GPA weight - NR, P, W,
CR - which is how schools that do not award D/F at undergraduate level are modelled.

Callers pass scales straight out of storage, and everything here is pure so the numbers can
be checked without a browser.
*/
(function (root) {
    "use strict";

    const STANDARD_ORDER = ["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "C-", "D+", "D", "D-", "F"];
    const STANDARD_POINTS = {
        "A+": 4, "A": 4, "A-": 3.67, "B+": 3.33, "B": 3, "B-": 2.67,
        "C+": 2.33, "C": 2, "C-": 1.67, "D+": 1.33, "D": 1, "D-": 0.67, "F": 0,
    };
    const STANDARD_CUTOFFS = {
        "A+": 97, "A": 93, "A-": 90, "B+": 87, "B": 83, "B-": 80,
        "C+": 77, "C": 73, "C-": 70, "D+": 67, "D": 63, "D-": 60, "F": 0,
    };

    function standardBounds() {
        const out = {};
        STANDARD_ORDER.forEach((label) => {
            out[label] = { cutoff: STANDARD_CUTOFFS[label], gpa: STANDARD_POINTS[label] };
        });
        return out;
    }

    function toNumber(value, fallback) {
        const n = typeof value === "number" ? value : parseFloat(String(value == null ? "" : value).trim());
        return Number.isFinite(n) ? n : fallback;
    }

    /*
    Accepts either the stored object shape or an already-normalised array. Returns rows sorted
    from the highest cutoff down, with numbers coerced, because a theme (or a hand-edited
    sync value) can carry strings, missing fields or keys in any order.
    */
    function normalizeScale(scale) {
        const rows = [];
        if (Array.isArray(scale)) {
            scale.forEach((row) => {
                if (!row) return;
                rows.push({
                    label: String(row.label == null ? "" : row.label).trim(),
                    min: toNumber(row.min != null ? row.min : row.cutoff, 0),
                    points: toNumber(row.points != null ? row.points : row.gpa, 0),
                    ignored: row.ignored === true,
                });
            });
        } else if (scale && typeof scale === "object") {
            Object.keys(scale).forEach((label) => {
                const row = scale[label] || {};
                rows.push({
                    label: String(label).trim(),
                    min: toNumber(row.cutoff != null ? row.cutoff : row.min, 0),
                    points: toNumber(row.gpa != null ? row.gpa : row.points, 0),
                    ignored: row.ignored === true,
                });
            });
        }
        // Highest cutoff first, and labels break ties so the result is deterministic.
        rows.sort((a, b) => (b.min - a.min) || a.label.localeCompare(b.label));
        return rows;
    }

    // The row a percentage falls into: the highest cutoff it meets. null when nothing matches.
    function matchRow(percent, scale) {
        const p = toNumber(percent, NaN);
        if (!Number.isFinite(p)) return null;
        let best = null;
        normalizeScale(scale).forEach((row) => {
            if (p >= row.min && (!best || row.min > best.min)) best = row;
        });
        return best;
    }

    // { label, points } - points is null for an ignored grade (it earns no GPA weight).
    function gradeFor(percent, scale) {
        const row = matchRow(percent, scale);
        if (!row) return { label: null, points: null, ignored: false };
        return {
            label: row.label,
            points: row.ignored ? null : row.points,
            ignored: row.ignored,
        };
    }

    /*
    Weighted quality points over credits.

    entries: [{ percent, credits, scale, ignored?, weightMultiplier? }]
    - credits <= 0 or a non-numeric percentage is skipped
    - an ignored grade (NR/P/W) keeps its label but adds no credits and no points
    - weightMultiplier adds honour points on top of the grade's points (weighted GPA)
    */
    function computeGpa(entries, options) {
        const opts = options || {};
        const weighted = opts.weighted === true;
        let qualityPoints = 0;
        let credits = 0;
        let skipped = 0;
        const graded = [];

        (entries || []).forEach((entry) => {
            if (!entry) return;
            const credit = toNumber(entry.credits, 0);
            const percent = toNumber(entry.percent, NaN);
            if (!Number.isFinite(percent) || credit <= 0) { skipped++; return; }
            const grade = gradeFor(percent, entry.scale);
            if (entry.ignored === true || grade.points == null) {
                skipped++;
                graded.push({ ...entry, label: grade.label, points: null });
                return;
            }
            const bonus = weighted ? toNumber(entry.weightMultiplier, 0) : 0;
            qualityPoints += (grade.points + bonus) * credit;
            credits += credit;
            graded.push({ ...entry, label: grade.label, points: grade.points });
        });

        return {
            gpa: credits > 0 ? qualityPoints / credits : null,
            credits,
            skipped,
            graded,
        };
    }

    root.crGpaCore = {
        STANDARD_ORDER,
        STANDARD_POINTS,
        STANDARD_CUTOFFS,
        standardBounds,
        normalizeScale,
        matchRow,
        gradeFor,
        computeGpa,
    };
    // Attach to the real global of whichever world is running us (content script, popup,
    // Node). `window` alone is not enough: a content script's window can differ from
    // globalThis in some hosts, and a global that silently lands somewhere else is exactly
    // how a "crGpaCore is not defined" leak happens.
})(typeof globalThis !== "undefined" ? globalThis : window);

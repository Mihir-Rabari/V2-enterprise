import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/env';
import { normaliseSize, sizesForSearch } from '../src/modules/chat/chat.tools';

test('size words and casing normalise to catalogue labels', () => {
    assert.equal(normaliseSize('medium'), 'M');
    assert.equal(normaliseSize(' m '), 'M');
    assert.equal(normaliseSize('Extra Large'), 'XL');
    assert.equal(normaliseSize('2xl'), 'XXL');
    assert.equal(normaliseSize('32'), '32');
});

test('shirt size maps to the store jeans chart (and back)', () => {
    const chart: [string, string[]][] = [['M', ['28']], ['L', ['30', '32']], ['XL', ['34']], ['XXL', ['36']], ['3XL', ['38']], ['4XL', ['40']], ['5XL', ['42']], ['6XL', ['44']]];
    for (const [letter, waists] of chart) {
        assert.deepEqual(sizesForSearch(letter, 'black jeans'), { sizes: waists, converted: true });
        for (const w of waists) assert.deepEqual(sizesForSearch(w, 'tshirt'), { sizes: [letter], converted: true });
    }
    assert.deepEqual(sizesForSearch('M', 'linen shirt'), { sizes: ['M'], converted: false });
    assert.deepEqual(sizesForSearch('32', 'pants'), { sizes: ['32'], converted: false });
});

import { buildShopUrl } from '../src/modules/chat/chat.tools';

test('buildShopUrl reproduces the search as shop URL state', () => {
    assert.equal(buildShopUrl({}), '/shop');
    assert.equal(buildShopUrl({ query: 'linen' }), '/shop?q=linen');
    const url = new URL('https://x.test' + buildShopUrl({
        query: 'jeans', categories: ['JEANS'], sizes: ['30', '32'], color: 'black', minPrice: null, maxPrice: 1500,
    }));
    assert.equal(url.pathname, '/shop');
    assert.equal(url.searchParams.get('q'), 'jeans');
    assert.equal(url.searchParams.get('categories'), 'JEANS');
    assert.equal(url.searchParams.get('prices'), 'Under ₹1000,₹1000 - ₹2000');
    assert.deepEqual(JSON.parse(url.searchParams.get('filters')!), { size: ['30', '32'], color: ['BLACK'] });
});

test('buildShopUrl leaves the price out when the budget covers every bucket or none is set', () => {
    assert.equal(new URL('https://x.test' + buildShopUrl({ query: 'a', minPrice: 0, maxPrice: 5000 })).searchParams.get('prices'), null);
    assert.equal(new URL('https://x.test' + buildShopUrl({ query: 'a', minPrice: 2500 })).searchParams.get('prices'), 'Over ₹2000');
});

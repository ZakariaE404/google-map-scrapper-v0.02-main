import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { createObjectCsvWriter } from 'csv-writer';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';
import axios from 'axios';

puppeteer.use(StealthPlugin());

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export async function startScraping(keywordsArg, filterWebsites = true, onLog) {
    // Array handling
    // Support function signature without filterWebsites for backward compatibility
    if (typeof filterWebsites === 'function') {
        onLog = filterWebsites;
        filterWebsites = true;
    }
    let keywords = Array.isArray(keywordsArg) ? keywordsArg : (keywordsArg ? [keywordsArg] : []);
    if (keywords.length > 5) {
        onLog('⚠️ Warning: Limited to 5 keywords maximum.');
        keywords = keywords.slice(0, 5);
    }

    if (keywords.length === 0) {
        onLog('❌ Error: No valid keywords provided.');
        return [];
    }
    
    onLog('Launching Puppeteer (Headless: false)...');
    const browser = await puppeteer.launch({
        headless: false,
        defaultViewport: null,
        args: ['--start-maximized', '--disable-notifications']
    });

    const allResults = [];

    for (let k = 0; k < keywords.length; k++) {
        const keyword = keywords[k].trim();
        if (!keyword) continue;

        onLog(`\n==========================================`);
        onLog(`🔎 Processing Keyword [${k+1}/${keywords.length}]: "${keyword}"`);
        onLog(`==========================================`);

        const page = await browser.newPage();
        const mapUrl = `https://www.google.com/maps/search/${encodeURIComponent(keyword)}`;
        
        onLog(`Navigating to: ${mapUrl}`);
        await page.goto(mapUrl, { waitUntil: 'networkidle2', timeout: 60000 });

        onLog('Waiting for results panel to load...');
        try {
            // Wait for feed/scroll container
            await page.waitForSelector('div[role="feed"]', { timeout: 15000 });
        } catch (e) {
            onLog('No results container found yet, continuing anyway...');
        }

        onLog('Starting infinite scroll to load items...');
        const TARGET_COUNT = 200;
        
        let items = [];
        let scrollAttempts = 0;
        let lastLength = 0;

        // SCROLLING LOGIC
        while (items.length < TARGET_COUNT && scrollAttempts < 40) {
            await page.evaluate(() => {
                const feed = document.querySelector('div[role="feed"]') || document.querySelector('.m6QErb.DxyBCb.kA9KIf.dS8AEf.ecceSd');
                if (feed) feed.scrollBy(0, feed.scrollHeight + 1000);
            });
            
            // Random human-like delay between scrolls
            const delay = Math.floor(Math.random() * (1500 - 800 + 1)) + 800;
            await new Promise(r => setTimeout(r, delay));

            items = await page.evaluate(() => {
                return Array.from(document.querySelectorAll('a[href*="/maps/place/"]')).map(a => a.href);
            });

            if (items.length === lastLength) {
                scrollAttempts++;
                onLog(`Waiting... stuck at ${items.length} items (Attempt ${scrollAttempts}/40)`);
                const endText = await page.evaluate(() => {
                    return document.body.innerText.includes("You've reached the end of the list.");
                });
                if (endText) {
                    onLog("Google says we have reached the end of the list.");
                    break;
                }
            } else {
                scrollAttempts = 0;
                onLog(`Scrolled: Found ${items.length} unique items so far...`);
            }
            lastLength = items.length;
        }

        // Deduplicate
        const uniqueUrls = [...new Set(items)].slice(0, TARGET_COUNT);
        onLog(`Finished scrolling. Extracting ${uniqueUrls.length} unique places...`);

        const keywordResults = [];
        
        // EXTRACTION LOGIC
        for (let i = 0; i < uniqueUrls.length; i++) {
            try {
                await page.goto(uniqueUrls[i], { waitUntil: 'domcontentloaded', timeout: 30000 });
                
                // Wait for panel to open
                await new Promise(r => setTimeout(r, 1500 + Math.random() * 800));
                
                const data = await page.evaluate(() => {
                    const nameNode = document.querySelector('h1.DUwDvf') || document.querySelector('h1');
                    const name = nameNode ? nameNode.innerText.trim() : 'N/A';
                    
                    const phoneNode = document.querySelector('button[data-item-id^="phone:tel:"]');
                    let phone = 'N/A';
                    if (phoneNode) {
                        const aria = phoneNode.getAttribute('aria-label') || phoneNode.innerText;
                        const match = aria.match(/(\+?[\d\s\-()]{7,})/);
                        if (match) phone = match[1].trim();
                    }

                    const websiteNode = document.querySelector('a[data-item-id="authority"]');
                    const website = websiteNode ? websiteNode.href : 'N/A';
                    
                    return { name, phone, website };
                });

                // Format WhatsApp Link (Morocco Detection)
                let whatsapp = 'N/A';
                if (data.phone !== 'N/A') {
                    const clean = data.phone.replace(/[^\d+]/g, '');
                    if (clean.startsWith('+2126') || clean.startsWith('+2127')) {
                        whatsapp = `https://wa.me/${clean.substring(1)}`;
                    } else if (clean.startsWith('06') || clean.startsWith('07')) {
                        whatsapp = `https://wa.me/212${clean.substring(1)}`;
                    } else if (clean.startsWith('2126') || clean.startsWith('2127')) {
                        whatsapp = `https://wa.me/${clean}`;
                    }
                }
                data.whatsapp = whatsapp;

                if (data.name !== 'N/A' && data.name !== '') {
                    // Smart Filtering (Lead Qualification)
                    const websiteText = data.website || '';
                    const lowerSite = websiteText.toLowerCase();

                    const isSocial = lowerSite.includes('facebook.com') || 
                                     lowerSite.includes('instagram.com') || 
                                     lowerSite.includes('linkedin.com') || 
                                     lowerSite.includes('twitter.com') || 
                                     lowerSite.includes('x.com') || 
                                     lowerSite.includes('linktr.ee') ||
                                     lowerSite.includes('maps.google.com');
                                     
                    let isNoWebsite = websiteText === 'N/A' || !websiteText.trim();
                    
                    // Check if website is dead/broken (only for custom domains)
                    if (!isNoWebsite && !isSocial) {
                        try {
                            const res = await axios.get(websiteText, { timeout: 8000 });
                            if (res.status >= 400) {
                                isNoWebsite = true;
                                onLog(`⚠️ Website broken (Status ${res.status}): ${websiteText}`);
                                data.website = `BROKEN (${res.status}) - ${websiteText}`;
                            }
                        } catch (err) {
                            isNoWebsite = true;
                            onLog(`⚠️ Website unreachable/timeout: ${websiteText}`);
                            data.website = `BROKEN (Error) - ${websiteText}`;
                        }
                    }
                    
                    if (!filterWebsites || isNoWebsite || isSocial) {
                        keywordResults.push(data);
                        allResults.push(data);
                        const waIndicator = whatsapp !== 'N/A' ? '🟩 WA' : '⬛ No WA';
                        const keptStr = filterWebsites ? 'QUALIFIED' : 'KEPT (FILTER OFF)';
                        onLog(`[${i + 1}/${uniqueUrls.length}] ✅ ${keptStr} | ${waIndicator} | ${data.name} | ${data.phone}`);
                    } else {
                        onLog(`[${i + 1}/${uniqueUrls.length}] ❌ SKIPPED (Custom Domain) | ${data.name} | ${data.website}`);
                    }
                }
            } catch (err) {
                onLog(`[${i + 1}/${uniqueUrls.length}] Error on current place. Skipping.`);
            }
        }

        await page.close();

        // CSV LOGIC FOR INDIVIDUAL KEYWORD
        const resultsDir = join(__dirname, 'results');
        if (!fs.existsSync(resultsDir)) {
            fs.mkdirSync(resultsDir, { recursive: true });
        }

        const sanitizedKeyword = keyword.replace(/\s+/g, '_').toLowerCase();
        const filePath = join(resultsDir, `${sanitizedKeyword}.csv`);

        const csvWriter = createObjectCsvWriter({
            path: filePath,
            header: [
                { id: 'name', title: 'Name' },
                { id: 'phone', title: 'Phone' },
                { id: 'whatsapp', title: 'WhatsApp URL' },
                { id: 'website', title: 'Website' }
            ],
            append: false // New file for each keyword iteration
        });

        if (keywordResults.length > 0) {
            await csvWriter.writeRecords(keywordResults);
            onLog(`✅ SUCCESS: ${keywordResults.length} qualified leads saved to results/${sanitizedKeyword}.csv!`);
        } else {
            onLog(`⚠️ WARNING: No qualified leads found for "${keyword}".`);
        }

        // Delay between keywords for safety (5-10 seconds)
        if (k < keywords.length - 1) {
            const randomDelay = Math.floor(Math.random() * (10000 - 5000 + 1)) + 5000;
            onLog(`\n⏳ Safety Delay: Waiting ${Math.round(randomDelay/1000)}s before processing next keyword...`);
            await new Promise(r => setTimeout(r, randomDelay));
        }
    }

    onLog(`\nClosing browser. Overall ${allResults.length} qualified leads collected across all keywords.`);
    await browser.close();

    return allResults;
}

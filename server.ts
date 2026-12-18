import './src/lib/loadEnv.ts';
import express from 'express';
import { randomInt } from 'node:crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { db, isDatabaseConfigured } from './src/db/index.ts';
import {
  FALLBACK_CATEGORIES,
  FALLBACK_PRODUCTS,
  FALLBACK_PROMOTIONS,
  FALLBACK_REVIEWS,
  FALLBACK_SETTINGS,
} from './src/db/fallbackCatalog.ts';
import {
  businessSettings,
  categories,
  coupons,
  customCakeBookings,
  customerEnquiries,
  customerReviews,
  newsletterSubscribers,
  notificationsLog,
  orderItems,
  orders,
  products,
  promotions,
  stockMovements,
  users,
} from './src/db/schema.ts';
import { ensureSeeded } from './src/db/seed.ts';
import { optionalAuth, requireAdmin, requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  buildWhatsappClickToChat,
  dispatchEmailNotification,
  dispatchWhatsappNotification,
} from './src/lib/notifications.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getImageBetaAi() {
  return new GoogleGenAI({
    apiKey: process.env['GEMINI_API_KEY'],
    apiVersion: 'v1beta',
    httpOptions: {
      timeout: 300_000,
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
}

function escapeHtml(raw: string | null | undefined): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(key: string, maxRequests = 30, windowMs = 60_000): boolean {
  const now = Date.now();
  const existing = rateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (existing.count >= maxRequests) return false;
  existing.count += 1;
  return true;
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

function calculateDeliveryFee(
  distanceKm: number,
  freeRadiusKm: number,
  extraKmRateInr: number,
): number {
  if (distanceKm <= freeRadiusKm) return 0;
  const chargeableKm = Math.max(0, distanceKm - freeRadiusKm);
  return Math.round(chargeableKm * extraKmRateInr);
}

/** Errors whose message is safe to show to shoppers (stock, validation...). */
class UserFacingError extends Error {}

/** Server-side Maps key. A browser (HTTP-referrer restricted) key is rejected by Google for server calls,
 *  so prefer a dedicated GOOGLE_MAPS_API_KEY and only fall back to the browser key. */
function getServerMapsKey(): string | undefined {
  return process.env['GOOGLE_MAPS_API_KEY'] || process.env['VITE_GOOGLE_MAPS_API_KEY'] || undefined;
}

function generateCode(prefix: string): string {
  const rand = randomInt(1000, 10000);
  const ts = String(Date.now()).slice(-4);
  return `${prefix}-${ts}${rand}`;
}

async function getActiveSettings() {
  if (!isDatabaseConfigured()) {
    return FALLBACK_SETTINGS;
  }
  try {
    await ensureSeeded();
    const rows = await db.select().from(businessSettings).limit(1);
    return rows[0] ?? FALLBACK_SETTINGS;
  } catch (err) {
    console.warn('getActiveSettings DB fallback triggered:', err);
    return FALLBACK_SETTINGS;
  }
}

export async function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  const allowedOrigins = (process.env['ALLOWED_ORIGINS'] || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  if (process.env['APP_URL']) {
    allowedOrigins.push(process.env['APP_URL'].trim().replace(/\/+$/, ''));
  }

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      const isTrustedHost =
        allowedOrigins.includes(origin) ||
        /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
        /^https:\/\/[a-z0-9-]+\.(vercel\.app|run\.app)$/i.test(origin);
      // Only echo trusted origins; untrusted sites get no CORS header (browser blocks them).
      if (isTrustedHost) {
        res.setHeader('Access-Control-Allow-Origin', origin);
      }
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.use(express.json({ limit: '6mb' }));

  // Routes below need a real database. Fail fast with a clear 503 instead of a confusing 400/500.
  app.use(
    [
      '/api/auth',
      '/api/coupons',
      '/api/orders',
      '/api/custom-cakes',
      '/api/enquiries',
      '/api/newsletter',
      '/api/reviews',
      '/api/admin',
    ],
    (_req, res, next) => {
      if (!isDatabaseConfigured()) {
        res.status(503).json({
          error: 'The store database is not connected yet. Please try again shortly or contact the shop on WhatsApp.',
          code: 'DB_NOT_CONFIGURED',
        });
        return;
      }
      next();
    },
  );

  app.get('/api/health', async (_req, res) => {
    if (!isDatabaseConfigured()) {
      res.json({
        ok: true,
        service: 'jdb-bakery-api',
        db: 'not_configured',
        fallbackCatalogActive: true,
        timestamp: new Date().toISOString(),
      });
      return;
    }
    try {
      await db.execute(sql`SELECT 1`);
      res.json({ ok: true, service: 'jdb-bakery-api', db: 'connected', timestamp: new Date().toISOString() });
    } catch (error) {
      console.error('Health check DB error:', error);
      res.status(503).json({
        ok: false,
        service: 'jdb-bakery-api',
        db: 'unavailable',
        error: 'Database connection failed. Check DATABASE_URL or SQL_* environment variables.',
      });
    }
  });

  // Public bootstrap payload
  app.get('/api/bootstrap', async (_req, res) => {
    const integrations = {
      whatsappCloudConfigured: Boolean(
        process.env['WHATSAPP_CLOUD_API_TOKEN'] && process.env['WHATSAPP_PHONE_NUMBER_ID'],
      ),
      resendConfigured: Boolean(process.env['RESEND_API_KEY']),
      mapsConfigured: Boolean(process.env['VITE_GOOGLE_MAPS_API_KEY']),
    };

    if (!isDatabaseConfigured()) {
      res.json({
        categories: FALLBACK_CATEGORIES,
        products: FALLBACK_PRODUCTS,
        promotions: FALLBACK_PROMOTIONS,
        settings: FALLBACK_SETTINGS,
        reviews: FALLBACK_REVIEWS,
        integrations,
        fallbackMode: true,
      });
      return;
    }

    try {
      await ensureSeeded();
      const [catList, prodList, promoList, settingsList, reviewList] = await Promise.all([
        db.select().from(categories).orderBy(categories.sortOrder),
        db.select().from(products).orderBy(products.id),
        db.select().from(promotions).orderBy(desc(promotions.id)),
        db.select().from(businessSettings).limit(1),
        db.select().from(customerReviews).where(eq(customerReviews.isApproved, true)).orderBy(desc(customerReviews.id)),
      ]);

      res.json({
        categories: catList,
        products: prodList,
        promotions: promoList.filter((p) => p.isActive),
        settings: settingsList[0] ?? FALLBACK_SETTINGS,
        reviews: reviewList,
        integrations,
      });
    } catch (error) {
      console.error('Bootstrap DB error, serving storefront fallback:', error);
      res.json({
        categories: FALLBACK_CATEGORIES,
        products: FALLBACK_PRODUCTS,
        promotions: FALLBACK_PROMOTIONS,
        settings: FALLBACK_SETTINGS,
        reviews: FALLBACK_REVIEWS,
        integrations,
        fallbackMode: true,
      });
    }
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
    res.json({ user: req.dbUser });
  });

  // Server-side distance proxy (Google Maps Routes API v2 + Geocoding fallback + Haversine fallback)
  app.post('/api/maps/distance', async (req, res) => {
    try {
      if (!checkRateLimit(`maps:${req.ip || 'anon'}`, 30, 60_000)) {
        res.status(429).json({ error: 'Too many distance requests. Please wait a minute.' });
        return;
      }
      const settings = await getActiveSettings();
      const { address, lat, lng } = req.body as {
        address?: string;
        lat?: number;
        lng?: number;
      };

      const apiKey = getServerMapsKey();
      let destLat = typeof lat === 'number' && Number.isFinite(lat) ? lat : null;
      let destLng = typeof lng === 'number' && Number.isFinite(lng) ? lng : null;
      let resolvedAddress = (address || '').trim();
      let source: 'google_routes' | 'google_geocode_haversine' | 'haversine' = 'haversine';

      if ((destLat === null || destLng === null) && resolvedAddress && apiKey) {
        const geocodeUrl = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
          `${resolvedAddress}, Eluru, Andhra Pradesh, India`,
        )}&key=${encodeURIComponent(apiKey)}`;
        const geoResp = await fetch(geocodeUrl);
        if (geoResp.ok) {
          const geoData = (await geoResp.json()) as {
            status?: string;
            results?: Array<{
              formatted_address?: string;
              geometry?: { location?: { lat: number; lng: number } };
            }>;
          };
          const first = geoData.results?.[0];
          if (first?.geometry?.location) {
            destLat = first.geometry.location.lat;
            destLng = first.geometry.location.lng;
            if (first.formatted_address) {
              resolvedAddress = first.formatted_address;
            }
          }
        }
      }

      if (destLat === null || destLng === null) {
        res.status(400).json({
          error: 'Could not locate coordinates for that address. Please pick a point on the map or enter an Eluru landmark.',
        });
        return;
      }

      let distanceKm = haversineKm(settings.shopLat, settings.shopLng, destLat, destLng);

      if (apiKey) {
        try {
          const routeResp = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': apiKey,
              'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration',
            },
            body: JSON.stringify({
              origin: {
                location: { latLng: { latitude: settings.shopLat, longitude: settings.shopLng } },
              },
              destination: {
                location: { latLng: { latitude: destLat, longitude: destLng } },
              },
              travelMode: 'DRIVE',
            }),
          });
          if (routeResp.ok) {
            const routeData = (await routeResp.json()) as {
              routes?: Array<{ distanceMeters?: number; duration?: string }>;
            };
            const meters = routeData.routes?.[0]?.distanceMeters;
            if (typeof meters === 'number' && meters > 0) {
              distanceKm = Math.round((meters / 1000) * 100) / 100;
              source = 'google_routes';
            }
          } else if (routeResp.status === 429) {
            res.status(429).json({
              error: 'Google Maps route quota temporarily exceeded.',
              status: 'RESOURCE_EXHAUSTED',
              fallbackDistanceKm: distanceKm,
            });
            return;
          }
        } catch {
          source = 'google_geocode_haversine';
        }
      }

      const deliveryFeeInr = calculateDeliveryFee(
        distanceKm,
        settings.freeDeliveryRadiusKm,
        settings.extraKmRateInr,
      );

      res.json({
        lat: destLat,
        lng: destLng,
        resolvedAddress,
        distanceKm,
        freeRadiusKm: settings.freeDeliveryRadiusKm,
        extraKmRateInr: settings.extraKmRateInr,
        deliveryFeeInr,
        isFreeDelivery: distanceKm <= settings.freeDeliveryRadiusKm,
        source,
      });
    } catch (error) {
      console.error('Distance calculation error:', error);
      res.status(500).json({ error: 'Failed to calculate delivery distance.' });
    }
  });

  app.post('/api/coupons/validate', async (req, res) => {
    try {
      await ensureSeeded();
      const { code, subtotalInr } = req.body as { code?: string; subtotalInr?: number };
      const normalized = (code || '').trim().toUpperCase();
      if (!normalized) {
        res.status(400).json({ error: 'Enter a coupon code.' });
        return;
      }
      const found = await db.select().from(coupons).where(eq(coupons.code, normalized)).limit(1);
      if (found.length === 0 || !found[0].isActive) {
        res.status(404).json({ error: 'Coupon code is invalid or inactive.' });
        return;
      }
      const coupon = found[0];
      if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
        res.status(400).json({ error: 'This coupon has expired.' });
        return;
      }
      const sub = Number(subtotalInr) || 0;
      if (sub < coupon.minOrderInr) {
        res.status(400).json({
          error: `Minimum order of ₹${coupon.minOrderInr} required for ${coupon.code}.`,
        });
        return;
      }
      const rawDiscount =
        coupon.discountType === 'percent'
          ? Math.round((sub * coupon.discountValue) / 100)
          : coupon.discountValue;
      const discountInr = Math.min(rawDiscount, coupon.maxDiscountInr, sub);
      res.json({ coupon, discountInr });
    } catch (error) {
      console.error('Coupon validation error:', error);
      res.status(500).json({ error: 'Unable to validate coupon right now.' });
    }
  });

  // Place Cash on Delivery order with transactional stock verification & reservation
  app.post('/api/orders', optionalAuth, async (req: AuthRequest, res) => {
    try {
      if (!checkRateLimit(`orders:${req.ip || 'anon'}`, 20, 60_000)) {
        res.status(429).json({ error: 'Too many order requests. Please wait a minute and retry.' });
        return;
      }
      const settings = await getActiveSettings();
      if (!settings.codEnabled) {
        res.status(400).json({ error: 'Cash on Delivery is currently paused by the store.' });
        return;
      }

      const {
        customerName,
        customerPhone,
        customerEmail,
        deliveryType,
        deliveryAddress,
        landmark,
        deliveryLat,
        deliveryLng,
        couponCode,
        specialInstructions,
        preferredDeliveryTime,
        items,
      } = req.body as {
        customerName?: string;
        customerPhone?: string;
        customerEmail?: string;
        deliveryType?: 'delivery' | 'pickup';
        deliveryAddress?: string;
        landmark?: string;
        deliveryLat?: number;
        deliveryLng?: number;
        couponCode?: string;
        specialInstructions?: string;
        preferredDeliveryTime?: string;
        items?: Array<{
          productId: number;
          quantity: number;
          variantLabel?: string;
          variantPriceInr?: number;
          cakeMessage?: string;
        }>;
      };

      if (!customerName?.trim() || !customerPhone?.trim() || !Array.isArray(items) || items.length === 0) {
        res.status(400).json({ error: 'Customer name, phone number, and at least one item are required.' });
        return;
      }

      const mode = deliveryType === 'pickup' ? 'pickup' : 'delivery';
      if (mode === 'delivery' && !deliveryAddress?.trim()) {
        res.status(400).json({ error: 'Delivery address is required for home delivery.' });
        return;
      }

      const hasValidCoords =
        typeof deliveryLat === 'number' &&
        Number.isFinite(deliveryLat) &&
        deliveryLat >= -90 &&
        deliveryLat <= 90 &&
        typeof deliveryLng === 'number' &&
        Number.isFinite(deliveryLng) &&
        deliveryLng >= -180 &&
        deliveryLng <= 180;

      let resolvedLat: number | null = hasValidCoords ? deliveryLat : null;
      let resolvedLng: number | null = hasValidCoords ? deliveryLng : null;
      let distanceKm = 0;
      let deliveryFeeInr = 0;

      if (mode === 'delivery') {
        const apiKey = getServerMapsKey();
        if ((resolvedLat === null || resolvedLng === null) && deliveryAddress?.trim() && apiKey) {
          try {
            const geocodeUrl = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(
              `${deliveryAddress.trim()}, Eluru, Andhra Pradesh, India`,
            )}&key=${encodeURIComponent(apiKey)}`;
            const geoResp = await fetch(geocodeUrl);
            if (geoResp.ok) {
              const geoData = (await geoResp.json()) as {
                results?: Array<{ geometry?: { location?: { lat: number; lng: number } } }>;
              };
              const loc = geoData.results?.[0]?.geometry?.location;
              if (loc) {
                resolvedLat = loc.lat;
                resolvedLng = loc.lng;
              }
            }
          } catch {
            // Fall back to default radius if geocoder unreachable
          }
        }
        if (resolvedLat !== null && resolvedLng !== null) {
          distanceKm = haversineKm(settings.shopLat, settings.shopLng, resolvedLat, resolvedLng);
        }
        deliveryFeeInr = calculateDeliveryFee(
          distanceKm,
          settings.freeDeliveryRadiusKm,
          settings.extraKmRateInr,
        );
      }

      const orderCode = generateCode('JDB');
      const productIds = [...new Set(items.map((i) => Number(i.productId)).filter((n) => Number.isInteger(n) && n > 0))];
      if (productIds.length === 0) {
        res.status(400).json({ error: 'Valid product items are required.' });
        return;
      }

      const result = await db.transaction(async (tx) => {
        const dbProducts = await tx.select().from(products).where(inArray(products.id, productIds));
        const prodMap = new Map(dbProducts.map((p) => [p.id, { ...p }]));

        let subtotalInr = 0;
        const preparedItems: Array<{
          productId: number;
          productName: string;
          unitPriceInr: number;
          quantity: number;
          customizationJson: string;
          lineTotalInr: number;
          previousQty: number;
          newQty: number;
          lowStockReached: boolean;
        }> = [];

        for (const item of items) {
          const qty = Math.floor(Number(item.quantity) || 0);
          if (!Number.isFinite(qty) || qty < 1 || qty > 100) {
            throw new UserFacingError('Item quantity must be between 1 and 100.');
          }
          const prod = prodMap.get(Number(item.productId));
          if (!prod || !prod.isAvailable) {
            throw new UserFacingError(`Product unavailable: ${item.productId}`);
          }
          if (prod.stockQty < qty) {
            throw new UserFacingError(`Insufficient stock for ${prod.nameEn}. Only ${prod.stockQty} left.`);
          }

          let unitPrice = prod.priceInr;
          if (item.variantLabel) {
            try {
              const variants = JSON.parse(prod.variantsJson || '[]') as Array<{
                label: string;
                priceInr: number;
              }>;
              const matched = variants.find((v) => v.label === item.variantLabel);
              if (matched) {
                unitPrice = matched.priceInr;
              } else if (variants.length > 0) {
                throw new UserFacingError(`Selected size/option is no longer available for ${prod.nameEn}.`);
              }
            } catch (variantErr) {
              if (variantErr instanceof UserFacingError) throw variantErr;
              // malformed variantsJson: keep base price
            }
          }

          const lineTotal = unitPrice * qty;
          subtotalInr += lineTotal;
          const previousQty = prod.stockQty;
          const newQty = previousQty - qty;
          prod.stockQty = newQty;

          const updatedRows = await tx
            .update(products)
            .set({
              stockQty: newQty,
              isAvailable: newQty > 0 ? prod.isAvailable : false,
              updatedAt: new Date(),
            })
            .where(and(eq(products.id, prod.id), gte(products.stockQty, qty)))
            .returning();

          if (updatedRows.length === 0) {
            throw new UserFacingError(`Stock changed while checking out ${prod.nameEn}. Please refresh and try again.`);
          }

          preparedItems.push({
            productId: prod.id,
            productName: item.variantLabel ? `${prod.nameEn} (${item.variantLabel})` : prod.nameEn,
            unitPriceInr: unitPrice,
            quantity: qty,
            customizationJson: JSON.stringify({
              variantLabel: item.variantLabel || '',
              cakeMessage: item.cakeMessage || '',
            }),
            lineTotalInr: lineTotal,
            previousQty,
            newQty,
            lowStockReached: newQty <= prod.lowStockThreshold,
          });
        }

        let discountInr = 0;
        const normalizedCoupon = (couponCode || '').trim().toUpperCase();
        if (normalizedCoupon) {
          const [coupon] = await tx
            .select()
            .from(coupons)
            .where(eq(coupons.code, normalizedCoupon))
            .limit(1);
          const notExpired = !coupon?.expiresAt || new Date(coupon.expiresAt) >= new Date();
          if (coupon && coupon.isActive && notExpired && subtotalInr >= coupon.minOrderInr) {
            const raw =
              coupon.discountType === 'percent'
                ? Math.round((subtotalInr * coupon.discountValue) / 100)
                : coupon.discountValue;
            discountInr = Math.min(raw, coupon.maxDiscountInr, subtotalInr);
          }
        }

        const taxableAmount = Math.max(0, subtotalInr - discountInr);
        const gstInr = Math.round((taxableAmount * settings.gstPercent) / 100);
        const totalInr = taxableAmount + gstInr + deliveryFeeInr;

        const [createdOrder] = await tx
          .insert(orders)
          .values({
            orderCode,
            userId: req.dbUser?.id ?? null,
            customerName: customerName.trim(),
            customerPhone: customerPhone.trim(),
            customerEmail: (customerEmail || '').trim(),
            deliveryType: mode,
            deliveryAddress: (deliveryAddress || '').trim(),
            landmark: (landmark || '').trim(),
            deliveryLat: resolvedLat,
            deliveryLng: resolvedLng,
            distanceKm,
            subtotalInr,
            discountInr,
            couponCode: discountInr > 0 ? normalizedCoupon : '',
            gstInr,
            deliveryFeeInr,
            totalInr,
            paymentMethod: 'COD',
            status: 'order_received',
            specialInstructions: (specialInstructions || '').trim(),
            preferredDeliveryTime: (preferredDeliveryTime || 'As soon as possible').trim(),
          })
          .returning();

        for (const pItem of preparedItems) {
          await tx.insert(orderItems).values({
            orderId: createdOrder.id,
            productId: pItem.productId,
            productName: pItem.productName,
            unitPriceInr: pItem.unitPriceInr,
            quantity: pItem.quantity,
            customizationJson: pItem.customizationJson,
            lineTotalInr: pItem.lineTotalInr,
          });
          await tx.insert(stockMovements).values({
            productId: pItem.productId,
            orderId: createdOrder.id,
            changeQty: -pItem.quantity,
            previousQty: pItem.previousQty,
            newQty: pItem.newQty,
            reason: `Reserved for COD Order ${orderCode}`,
            performedBy: customerName.trim(),
          });
        }

        return { createdOrder, preparedItems };
      });

      const itemsSummary = result.preparedItems
        .map((i) => `${i.productName} x${i.quantity} (₹${i.lineTotalInr})`)
        .join(', ');
      const whatsappMsg = [
        `*New COD Order: ${orderCode}*`,
        `JDB Bakery and Food Stall, Eluru`,
        `Customer: ${result.createdOrder.customerName} (${result.createdOrder.customerPhone})`,
        `Type: ${result.createdOrder.deliveryType === 'pickup' ? 'Store Pickup' : `Home Delivery (${distanceKm} km)`}`,
        result.createdOrder.deliveryAddress ? `Address: ${result.createdOrder.deliveryAddress}` : '',
        `Items: ${itemsSummary}`,
        `Total Payable (Cash on Delivery): ₹${result.createdOrder.totalInr}`,
      ]
        .filter(Boolean)
        .join('\n');

      // The order is already committed: a notification failure must NOT turn into an "order failed" response
      // (the customer would retry and create a duplicate order).
      const [emailSettled, whatsappSettled] = await Promise.allSettled([
        dispatchEmailNotification({
          to: result.createdOrder.customerEmail || settings.businessEmail,
          subject: `JDB Bakery Order ${orderCode} Received (Cash on Delivery)`,
          html: `<h2>Order ${escapeHtml(orderCode)} Received</h2><p>Thank you ${escapeHtml(result.createdOrder.customerName)}! Your Cash on Delivery order total is <strong>₹${result.createdOrder.totalInr}</strong>.</p><p>Items: ${escapeHtml(itemsSummary)}</p>`,
          eventType: 'order_received',
          referenceCode: orderCode,
        }),
        dispatchWhatsappNotification({
          recipientPhone: result.createdOrder.customerPhone,
          businessWhatsapp: settings.whatsappNumber,
          message: whatsappMsg,
          eventType: 'order_received',
          referenceCode: orderCode,
        }),
      ]);
      const emailStatus =
        emailSettled.status === 'fulfilled' ? emailSettled.value : { sent: false, error: 'notification_failed' };
      const whatsappStatus =
        whatsappSettled.status === 'fulfilled' ? whatsappSettled.value : { sent: false, error: 'notification_failed' };
      if (emailSettled.status === 'rejected') console.error('Order email notification failed:', emailSettled.reason);
      if (whatsappSettled.status === 'rejected') {
        console.error('Order WhatsApp notification failed:', whatsappSettled.reason);
      }

      // Low-stock alert check
      const lowStockItems = result.preparedItems.filter((i) => i.lowStockReached);
      if (lowStockItems.length > 0 && settings.businessEmail) {
        // Awaited (not fire-and-forget): serverless functions can be frozen right after the response is sent.
        await dispatchEmailNotification({
          to: settings.businessEmail,
          subject: `Low Stock Alert — JDB Bakery (${lowStockItems.length} item(s))`,
          html: `<p>The following items are low in stock after Order ${escapeHtml(orderCode)}:</p><ul>${lowStockItems
            .map((i) => `<li>${escapeHtml(i.productName)}: ${i.newQty} left</li>`)
            .join('')}</ul>`,
          eventType: 'low_stock_alert',
          referenceCode: orderCode,
        }).catch((e: unknown) => console.error('Low stock alert failed:', e));
      }

      res.status(201).json({
        order: result.createdOrder,
        items: result.preparedItems,
        notifications: {
          email: emailStatus,
          whatsapp: whatsappStatus,
          whatsappClickToChatUrl: buildWhatsappClickToChat(settings.whatsappNumber, whatsappMsg),
        },
      });
    } catch (error) {
      console.error('Order creation error:', error);
      if (error instanceof UserFacingError) {
        res.status(400).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Unable to place your order right now. Please try again or call the shop.' });
    }
  });

  // Track order with orderCode + phone verification
  app.get('/api/orders/track', async (req, res) => {
    try {
      if (!checkRateLimit(`track:${req.ip || 'anon'}`, 10, 60_000)) {
        res.status(429).json({ error: 'Too many tracking attempts. Please wait a minute.' });
        return;
      }
      const orderCode = String(req.query['orderCode'] || '').trim().toUpperCase();
      const phone = String(req.query['phone'] || '').replace(/[^\d]/g, '');
      if (!orderCode || phone.length < 4) {
        res.status(400).json({ error: 'Order ID and at least the last 4 digits of your phone number are required.' });
        return;
      }
      const found = await db.select().from(orders).where(eq(orders.orderCode, orderCode)).limit(1);
      if (found.length === 0) {
        res.status(404).json({ error: 'Order not found. Please check your Order ID.' });
        return;
      }
      const order = found[0];
      const orderDigits = order.customerPhone.replace(/[^\d]/g, '');
      if (!orderDigits.endsWith(phone.slice(-4)) && orderDigits !== phone) {
        res.status(403).json({ error: 'Phone number verification failed for this Order ID.' });
        return;
      }
      const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
      res.json({ order, items });
    } catch (error) {
      console.error('Order tracking error:', error);
      res.status(500).json({ error: 'Unable to track order right now.' });
    }
  });

  app.get('/api/orders/mine', requireAuth, async (req: AuthRequest, res) => {
    try {
      const userOrders = await db
        .select()
        .from(orders)
        .where(eq(orders.userId, req.dbUser!.id))
        .orderBy(desc(orders.id));
      res.json({ orders: userOrders });
    } catch (error) {
      console.error('Fetch my orders error:', error);
      res.status(500).json({ error: 'Unable to load your orders.' });
    }
  });

  // Custom Birthday Cake Bookings
  app.post('/api/custom-cakes', optionalAuth, async (req: AuthRequest, res) => {
    try {
      if (!checkRateLimit(`cake:${req.ip || 'anon'}`, 10, 60_000)) {
        res.status(429).json({ error: 'Too many requests. Please try again in a minute.' });
        return;
      }
      const settings = await getActiveSettings();
      const {
        customerName,
        customerPhone,
        customerEmail,
        flavour,
        weightKg,
        eggType,
        designPreference,
        cakeMessage,
        eventDate,
        eventTime,
        specialInstructions,
        referenceImageData,
        layeredSvgData,
      } = req.body as Record<string, string>;

      if (!customerName?.trim() || !customerPhone?.trim() || !flavour || !weightKg || !eventDate) {
        res.status(400).json({ error: 'Name, phone, flavour, weight, and date are required.' });
        return;
      }

      const bookingCode = generateCode('CAKE');
      const [booking] = await db
        .insert(customCakeBookings)
        .values({
          bookingCode,
          userId: req.dbUser?.id ?? null,
          customerName: customerName.trim(),
          customerPhone: customerPhone.trim(),
          customerEmail: (customerEmail || '').trim(),
          flavour,
          weightKg,
          eggType: eggType || 'Eggless',
          designPreference: designPreference || 'Classic Cream Finish',
          cakeMessage: (cakeMessage || '').trim(),
          eventDate,
          eventTime: eventTime || '6:00 PM',
          specialInstructions: (specialInstructions || '').trim(),
          referenceImageData: (referenceImageData || '').slice(0, 2_000_000),
          layeredSvgData: (layeredSvgData || '').slice(0, 500_000),
          status: 'pending_quote',
        })
        .returning();

      const waMsg = [
        `*Custom Cake Booking Request: ${bookingCode}*`,
        `Customer: ${booking.customerName} (${booking.customerPhone})`,
        `Flavour: ${booking.flavour} · Weight: ${booking.weightKg} · ${booking.eggType}`,
        `Design: ${booking.designPreference}`,
        booking.cakeMessage ? `Message on Cake: "${booking.cakeMessage}"` : '',
        `Event Date & Time: ${booking.eventDate} at ${booking.eventTime}`,
      ]
        .filter(Boolean)
        .join('\n');

      const [emailRes, waRes] = await Promise.all([
        dispatchEmailNotification({
          to: booking.customerEmail || settings.businessEmail,
          subject: `Custom Cake Booking ${bookingCode} Received — JDB Bakery`,
          html: `<h2>Custom Cake Request ${escapeHtml(bookingCode)}</h2><p>We received your ${escapeHtml(booking.weightKg)} ${escapeHtml(booking.flavour)} custom cake request for ${escapeHtml(booking.eventDate)}. K. Durga Rao Garu will confirm the quote shortly.</p>`,
          eventType: 'custom_cake_booking',
          referenceCode: bookingCode,
        }),
        dispatchWhatsappNotification({
          recipientPhone: booking.customerPhone,
          businessWhatsapp: settings.whatsappNumber,
          message: waMsg,
          eventType: 'custom_cake_booking',
          referenceCode: bookingCode,
        }),
      ]);

      res.status(201).json({
        booking,
        notifications: {
          email: emailRes,
          whatsapp: waRes,
          whatsappClickToChatUrl: buildWhatsappClickToChat(settings.whatsappNumber, waMsg),
        },
      });
    } catch (error) {
      console.error('Custom cake booking error:', error);
      res.status(500).json({ error: 'Unable to submit custom cake request.' });
    }
  });

  app.post('/api/enquiries', async (req, res) => {
    try {
      if (!checkRateLimit(`enq:${req.ip || 'anon'}`, 15, 60_000)) {
        res.status(429).json({ error: 'Too many requests. Please try again in a minute.' });
        return;
      }
      const settings = await getActiveSettings();
      const { name, phone, email, subject, message } = req.body as Record<string, string>;
      if (!name?.trim() || !phone?.trim() || !message?.trim()) {
        res.status(400).json({ error: 'Name, phone, and message are required.' });
        return;
      }
      const [enquiry] = await db
        .insert(customerEnquiries)
        .values({
          name: name.trim(),
          phone: phone.trim(),
          email: (email || '').trim(),
          subject: (subject || 'Store Enquiry').trim(),
          message: message.trim(),
        })
        .returning();

      if (email?.trim()) {
        await dispatchEmailNotification({
          to: email.trim(),
          subject: 'We received your enquiry — JDB Bakery and Food Stall',
          html: `<p>Namaste ${escapeHtml(name.trim())}, thank you for contacting JDB Bakery in Eluru. We will get back to you shortly.</p>`,
          eventType: 'enquiry_ack',
          referenceCode: `ENQ-${enquiry.id}`,
        });
      }

      res.status(201).json({
        enquiry,
        whatsappUrl: buildWhatsappClickToChat(
          settings.whatsappNumber,
          `Enquiry from ${name.trim()} (${phone.trim()}): ${message.trim()}`,
        ),
      });
    } catch (error) {
      console.error('Enquiry error:', error);
      res.status(500).json({ error: 'Failed to submit enquiry.' });
    }
  });

  app.post('/api/newsletter', async (req, res) => {
    try {
      const { email } = req.body as { email?: string };
      if (!checkRateLimit(`news:${req.ip || 'anon'}`, 10, 60_000)) {
        res.status(429).json({ error: 'Too many requests. Please try again in a minute.' });
        return;
      }
      if (!email?.trim() || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        res.status(400).json({ error: 'Please enter a valid email address.' });
        return;
      }
      await db
        .insert(newsletterSubscribers)
        .values({ email: email.trim().toLowerCase() })
        .onConflictDoNothing();
      res.status(201).json({ ok: true });
    } catch (error) {
      console.error('Newsletter error:', error);
      res.status(500).json({ error: 'Failed to subscribe.' });
    }
  });

  app.post('/api/reviews', async (req, res) => {
    try {
      const { customerName, location, rating, comment } = req.body as {
        customerName?: string;
        location?: string;
        rating?: number;
        comment?: string;
      };
      if (!checkRateLimit(`review:${req.ip || 'anon'}`, 5, 60_000)) {
        res.status(429).json({ error: 'Too many reviews. Please try again in a minute.' });
        return;
      }
      if (!customerName?.trim() || !comment?.trim()) {
        res.status(400).json({ error: 'Name and review comment are required.' });
        return;
      }
      const [review] = await db
        .insert(customerReviews)
        .values({
          customerName: customerName.trim().slice(0, 80),
          location: (location || 'Eluru').trim().slice(0, 80),
          rating: Math.min(5, Math.max(1, Number(rating) || 5)),
          comment: comment.trim().slice(0, 1000),
          isApproved: true,
        })
        .returning();
      res.status(201).json({ review });
    } catch (error) {
      console.error('Review submission error:', error);
      res.status(500).json({ error: 'Failed to post review.' });
    }
  });

  // Nano Banana 3 Editable-Layer SVG Generation (v1beta imageBetaAi)
  app.post('/api/ai/svg-layers', async (req, res) => {
    try {
      const { prompt, mode } = req.body as { prompt?: string; mode?: 'cake' | 'promo' };
      if (!prompt?.trim()) {
        res.status(400).json({ error: 'Prompt is required to generate an editable layered SVG.' });
        return;
      }
      if (!process.env['GEMINI_API_KEY']) {
        res.status(400).json({
          error: 'A paid Gemini API key is required in Settings > Secrets to generate AI layered SVGs with Nano Banana 3. You can still customize the built-in multi-layer bakery SVG templates below.',
          requiresPaidKey: true,
        });
        return;
      }

      const fullPrompt =
        mode === 'promo'
          ? `Create a clean, warm artisanal bakery promotional banner vector graphic in layered SVG format for JDB Bakery and Food Stall (Chocolate Brown #4B1F0F, Golden Yellow #F5B82E, Warm Cream #FFF8EC). Separate distinct background, decorative border, illustration, and text elements into named <g> groups with readable <text> elements. Theme: ${prompt.trim()}`
          : `Create a celebratory custom birthday cake topper and greeting card vector illustration in layered SVG format (Chocolate Brown #4B1F0F, Golden Yellow #F5B82E, Warm Cream #FFF8EC). Organize into clean named <g> layers (background, frame, cake/decoration, headline text, subtitle text). Theme: ${prompt.trim()}`;

      const interaction = await getImageBetaAi().interactions.create({
        model: 'gemini-nano-banana-3',
        input: fullPrompt,
        generation_config: {
          image_config: { task: 'svg_layering' },
          thinking_level: 'medium',
        },
        store: false,
      });

      let svgContent = '';
      let previewDataUrl = '';

      for (const step of interaction.steps ?? []) {
        if (step.type === 'model_output') {
          for (const block of step.content ?? []) {
            if (block.type === 'image' && block.data) {
              if (block.mime_type === 'image/svg+xml') {
                svgContent = Buffer.from(block.data, 'base64').toString('utf-8');
              } else {
                previewDataUrl = `data:${block.mime_type || 'image/png'};base64,${block.data}`;
              }
            }
          }
        }
      }

      if (!svgContent && interaction.output_image?.data) {
        if (interaction.output_image.mime_type === 'image/svg+xml') {
          svgContent = Buffer.from(interaction.output_image.data, 'base64').toString('utf-8');
        }
      }

      if (!svgContent) {
        res.status(502).json({
          error: 'No layered SVG block was returned by the model. Try adjusting your prompt or customize a template.',
        });
        return;
      }

      res.json({ svg: svgContent, previewDataUrl });
    } catch (error: unknown) {
      console.error('Nano Banana 3 SVG layering error:', error);
      const errMsg = error instanceof Error ? error.message : String(error);
      const isQuotaOrKey =
        errMsg.includes('403') ||
        errMsg.includes('429') ||
        errMsg.includes('PERMISSION_DENIED') ||
        errMsg.includes('RESOURCE_EXHAUSTED') ||
        errMsg.includes('paid');
      res.status(isQuotaOrKey ? 402 : 500).json({
        error: isQuotaOrKey
          ? 'Nano Banana 3 requires a billing-enabled Gemini API key in Settings > Secrets. Meanwhile, you can use and customize the built-in multi-layer SVG templates.'
          : `SVG generation failed: ${errMsg}`,
        requiresPaidKey: isQuotaOrKey,
      });
    }
  });

  // Protected Admin Routes
  app.get('/api/admin/overview', requireAdmin, async (_req, res) => {
    try {
      await ensureSeeded();
      const [
        allOrders,
        allOrderItems,
        allProducts,
        allCategories,
        allBookings,
        allMovements,
        allCoupons,
        allPromos,
        allEnquiries,
        allUsers,
        allLogs,
        settingsRows,
      ] = await Promise.all([
        db.select().from(orders).orderBy(desc(orders.id)),
        db.select().from(orderItems),
        db.select().from(products).orderBy(products.id),
        db.select().from(categories).orderBy(categories.sortOrder),
        db.select().from(customCakeBookings).orderBy(desc(customCakeBookings.id)),
        db.select().from(stockMovements).orderBy(desc(stockMovements.id)).limit(100),
        db.select().from(coupons).orderBy(desc(coupons.id)),
        db.select().from(promotions).orderBy(desc(promotions.id)),
        db.select().from(customerEnquiries).orderBy(desc(customerEnquiries.id)),
        db.select().from(users).orderBy(desc(users.id)),
        db.select().from(notificationsLog).orderBy(desc(notificationsLog.id)).limit(50),
        db.select().from(businessSettings).limit(1),
      ]);

      const todayStr = new Date().toISOString().slice(0, 10);
      const nonCancelled = allOrders.filter((o) => o.status !== 'cancelled');
      const totalRevenue = nonCancelled.reduce((sum, o) => sum + o.totalInr, 0);
      const todaysSales = nonCancelled
        .filter((o) => new Date(o.createdAt).toISOString().slice(0, 10) === todayStr)
        .reduce((sum, o) => sum + o.totalInr, 0);

      const itemsByOrder = new Map<number, typeof allOrderItems>();
      for (const item of allOrderItems) {
        const list = itemsByOrder.get(item.orderId) || [];
        list.push(item);
        itemsByOrder.set(item.orderId, list);
      }

      const ordersWithItems = allOrders.map((o) => ({
        ...o,
        items: itemsByOrder.get(o.id) || [],
      }));

      res.json({
        kpis: {
          totalRevenue,
          todaysSales,
          totalOrders: allOrders.length,
          pendingOrders: allOrders.filter((o) =>
            ['order_received', 'order_confirmed', 'preparing'].includes(o.status),
          ).length,
          completedOrders: allOrders.filter((o) => o.status === 'delivered').length,
          cancelledOrders: allOrders.filter((o) => o.status === 'cancelled').length,
          totalCustomers: new Set(allOrders.map((o) => o.customerPhone)).size + allUsers.length,
          lowStockCount: allProducts.filter((p) => p.stockQty <= p.lowStockThreshold).length,
        },
        orders: ordersWithItems,
        products: allProducts,
        categories: allCategories,
        customBookings: allBookings,
        stockMovements: allMovements,
        coupons: allCoupons,
        promotions: allPromos,
        enquiries: allEnquiries,
        users: allUsers,
        notificationsLog: allLogs,
        settings: settingsRows[0],
      });
    } catch (error) {
      console.error('Admin overview error:', error);
      res.status(500).json({ error: 'Failed to load admin overview.' });
    }
  });

  app.patch('/api/admin/orders/:id/status', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const orderId = parsePositiveInt(req.params['id']);
      if (!orderId) {
        res.status(400).json({ error: 'Invalid order ID.' });
        return;
      }
      const { status } = req.body as { status?: string };
      const validStatuses = [
        'order_received',
        'order_confirmed',
        'preparing',
        'ready_out_for_delivery',
        'delivered',
        'cancelled',
      ];
      if (!status || !validStatuses.includes(status)) {
        res.status(400).json({ error: 'Invalid order status.' });
        return;
      }

      const settings = await getActiveSettings();
      const updatedOrder = await db.transaction(async (tx) => {
        const [existing] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
        if (!existing) throw new Error('Order not found.');
        if (existing.status === 'cancelled' && status !== 'cancelled') {
          throw new Error('Cancelled orders cannot be reopened (stock was already released). Create a new order instead.');
        }

        if (status === 'cancelled' && existing.status !== 'cancelled') {
          const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
          for (const item of items) {
            if (!item.productId) continue;
            const [prod] = await tx
              .select()
              .from(products)
              .where(eq(products.id, item.productId))
              .limit(1);
            if (prod) {
              const newQty = prod.stockQty + item.quantity;
              await tx
                .update(products)
                .set({ stockQty: newQty, isAvailable: true, updatedAt: new Date() })
                .where(eq(products.id, prod.id));
              await tx.insert(stockMovements).values({
                productId: prod.id,
                orderId: existing.id,
                changeQty: item.quantity,
                previousQty: prod.stockQty,
                newQty,
                reason: `Restored from cancelled Order ${existing.orderCode}`,
                performedBy: req.dbUser?.email || 'admin',
              });
            }
          }
        }

        const [updated] = await tx
          .update(orders)
          .set({ status, updatedAt: new Date() })
          .where(eq(orders.id, orderId))
          .returning();
        return updated;
      });

      const statusMsg = `JDB Bakery Update for Order ${updatedOrder.orderCode}: Status is now "${status.replace(
        /_/g,
        ' ',
      )}". Total COD: ₹${updatedOrder.totalInr}.`;

      if (updatedOrder.customerEmail) {
        await dispatchEmailNotification({
          to: updatedOrder.customerEmail,
          subject: `Order ${updatedOrder.orderCode} Update — JDB Bakery`,
          html: `<p>${escapeHtml(statusMsg)}</p>`,
          eventType: `order_${status}`,
          referenceCode: updatedOrder.orderCode,
        }).catch((e: unknown) => console.error('Status email failed:', e));
      }

      const waRes = await dispatchWhatsappNotification({
        recipientPhone: updatedOrder.customerPhone,
        businessWhatsapp: settings.whatsappNumber,
        message: statusMsg,
        eventType: `order_${status}`,
        referenceCode: updatedOrder.orderCode,
      }).catch((e: unknown) => {
        console.error('Status WhatsApp failed:', e);
        return null;
      });

      res.json({
        order: updatedOrder,
        whatsappClickToChatUrl: buildWhatsappClickToChat(updatedOrder.customerPhone, statusMsg),
        whatsappStatus: waRes,
      });
    } catch (error) {
      console.error('Update order status error:', error);
      res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to update status.' });
    }
  });

  const sanitizeProductImageUrl = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const val = raw.trim();
    if (!val || val.length > 2_000_000) return null;
    if (
      val.startsWith('/assets/') ||
      val.startsWith('https://') ||
      val.startsWith('http://') ||
      /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(val)
    ) {
      return val;
    }
    return null;
  };

  app.post('/api/admin/products', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const {
        categoryId,
        nameEn,
        nameTe,
        nameHi,
        descriptionEn,
        descriptionTe,
        descriptionHi,
        priceInr,
        unitLabel,
        stockQty,
        lowStockThreshold,
        imageUrl,
        isAvailable,
        isFeatured,
        isTodaysSpecial,
        variantsJson,
      } = req.body as Record<string, unknown>;

      if (!categoryId || !nameEn || !priceInr) {
        res.status(400).json({ error: 'Category, English name, and price in ₹ are required.' });
        return;
      }

      const safeImage =
        sanitizeProductImageUrl(imageUrl) ||
        '/assets/aistudio/WhatsApp_Image_2026-12-18_at_1.41.24_PM_461405c5.jpeg';

      const slug = `${String(nameEn)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString().slice(-4)}`;

      const [created] = await db
        .insert(products)
        .values({
          categoryId: Number(categoryId),
          slug,
          nameEn: String(nameEn),
          nameTe: String(nameTe || nameEn),
          nameHi: String(nameHi || nameEn),
          descriptionEn: String(descriptionEn || ''),
          descriptionTe: String(descriptionTe || descriptionEn || ''),
          descriptionHi: String(descriptionHi || descriptionEn || ''),
          priceInr: Math.max(1, Number(priceInr)),
          unitLabel: String(unitLabel || '1 Unit'),
          stockQty: Math.max(0, Number(stockQty ?? 20)),
          lowStockThreshold: Math.max(1, Number(lowStockThreshold ?? 5)),
          imageUrl: safeImage,
          isAvailable: Boolean(isAvailable ?? true),
          isFeatured: Boolean(isFeatured ?? false),
          isTodaysSpecial: Boolean(isTodaysSpecial ?? false),
          isDemoData: false,
          variantsJson: String(variantsJson || '[]'),
        })
        .returning();

      res.status(201).json({ product: created });
    } catch (error) {
      console.error('Create product error:', error);
      res.status(500).json({ error: 'Failed to create product.' });
    }
  });

  app.post('/api/admin/products/bulk-stock', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { updates } = req.body as {
        updates?: Array<{
          id: number;
          stockQty?: number;
          priceInr?: number;
          lowStockThreshold?: number;
          isAvailable?: boolean;
          imageUrl?: string;
        }>;
      };
      if (!Array.isArray(updates) || updates.length === 0) {
        res.status(400).json({ error: 'Provide at least one product stock update.' });
        return;
      }

      const updatedCount = await db.transaction(async (tx) => {
        let count = 0;
        for (const u of updates) {
          const id = parsePositiveInt(String(u.id));
          if (!id) continue;
          const [existing] = await tx.select().from(products).where(eq(products.id, id)).limit(1);
          if (!existing) continue;

          const nextStock =
            typeof u.stockQty === 'number' && Number.isFinite(u.stockQty)
              ? Math.max(0, Math.floor(u.stockQty))
              : existing.stockQty;
          const nextPrice =
            typeof u.priceInr === 'number' && Number.isFinite(u.priceInr)
              ? Math.max(1, Math.round(u.priceInr))
              : existing.priceInr;
          const nextThreshold =
            typeof u.lowStockThreshold === 'number' && Number.isFinite(u.lowStockThreshold)
              ? Math.max(1, Math.floor(u.lowStockThreshold))
              : existing.lowStockThreshold;
          const nextAvailable =
            typeof u.isAvailable === 'boolean' ? u.isAvailable : nextStock > 0;
          const safeImg = u.imageUrl !== undefined ? sanitizeProductImageUrl(u.imageUrl) : null;

          await tx
            .update(products)
            .set({
              stockQty: nextStock,
              priceInr: nextPrice,
              lowStockThreshold: nextThreshold,
              isAvailable: nextAvailable,
              ...(safeImg && { imageUrl: safeImg }),
              isDemoData: false,
              updatedAt: new Date(),
            })
            .where(eq(products.id, id));

          if (nextStock !== existing.stockQty) {
            await tx.insert(stockMovements).values({
              productId: id,
              changeQty: nextStock - existing.stockQty,
              previousQty: existing.stockQty,
              newQty: nextStock,
              reason: 'Bulk Store Stock Update',
              performedBy: req.dbUser?.email || 'admin',
            });
          }
          count += 1;
        }
        return count;
      });

      res.json({ updatedCount });
    } catch (error) {
      console.error('Bulk stock update error:', error);
      res.status(500).json({ error: 'Failed to save bulk stock updates.' });
    }
  });

  app.patch('/api/admin/products/:id', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveInt(req.params['id']);
      if (!id) {
        res.status(400).json({ error: 'Invalid product ID.' });
        return;
      }
      const payload = req.body as Record<string, unknown>;
      const safeImg =
        payload['imageUrl'] !== undefined ? sanitizeProductImageUrl(payload['imageUrl']) : null;
      if (payload['imageUrl'] !== undefined && !safeImg) {
        res.status(400).json({ error: 'Invalid image format. Upload JPG, PNG, WebP, or GIF.' });
        return;
      }

      const updated = await db.transaction(async (tx) => {
        const [existing] = await tx.select().from(products).where(eq(products.id, id)).limit(1);
        if (!existing) return null;

        const nextStock =
          payload['stockQty'] !== undefined && Number.isFinite(Number(payload['stockQty']))
            ? Math.max(0, Math.floor(Number(payload['stockQty'])))
            : existing.stockQty;

        const [saved] = await tx
          .update(products)
          .set({
            ...(payload['categoryId'] !== undefined && { categoryId: Number(payload['categoryId']) }),
            ...(payload['nameEn'] !== undefined && { nameEn: String(payload['nameEn']) }),
            ...(payload['nameTe'] !== undefined && { nameTe: String(payload['nameTe']) }),
            ...(payload['nameHi'] !== undefined && { nameHi: String(payload['nameHi']) }),
            ...(payload['descriptionEn'] !== undefined && { descriptionEn: String(payload['descriptionEn']) }),
            ...(payload['descriptionTe'] !== undefined && { descriptionTe: String(payload['descriptionTe']) }),
            ...(payload['descriptionHi'] !== undefined && { descriptionHi: String(payload['descriptionHi']) }),
            ...(payload['priceInr'] !== undefined && { priceInr: Math.max(1, Number(payload['priceInr'])) }),
            ...(payload['unitLabel'] !== undefined && { unitLabel: String(payload['unitLabel']) }),
            ...(payload['stockQty'] !== undefined && { stockQty: nextStock }),
            ...(payload['lowStockThreshold'] !== undefined && {
              lowStockThreshold: Math.max(1, Number(payload['lowStockThreshold'])),
            }),
            ...(safeImg && { imageUrl: safeImg }),
            ...(payload['isAvailable'] !== undefined && { isAvailable: Boolean(payload['isAvailable']) }),
            ...(payload['isFeatured'] !== undefined && { isFeatured: Boolean(payload['isFeatured']) }),
            ...(payload['isTodaysSpecial'] !== undefined && {
              isTodaysSpecial: Boolean(payload['isTodaysSpecial']),
            }),
            ...(payload['variantsJson'] !== undefined && { variantsJson: String(payload['variantsJson']) }),
            isDemoData: false,
            updatedAt: new Date(),
          })
          .where(eq(products.id, id))
          .returning();

        if (nextStock !== existing.stockQty) {
          await tx.insert(stockMovements).values({
            productId: id,
            changeQty: nextStock - existing.stockQty,
            previousQty: existing.stockQty,
            newQty: nextStock,
            reason: 'Admin Product & Stock Update',
            performedBy: req.dbUser?.email || 'admin',
          });
        }
        return saved;
      });

      if (!updated) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }
      res.json({ product: updated });
    } catch (error) {
      console.error('Update product error:', error);
      res.status(500).json({ error: 'Failed to update product.' });
    }
  });

  app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
    try {
      const id = parsePositiveInt(req.params['id']);
      if (!id) {
        res.status(400).json({ error: 'Invalid product ID.' });
        return;
      }
      await db.delete(products).where(eq(products.id, id));
      res.json({ ok: true });
    } catch (error) {
      console.error('Delete product error:', error);
      res.status(500).json({ error: 'Failed to delete product.' });
    }
  });

  app.post('/api/admin/products/:id/stock', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = parsePositiveInt(req.params['id']);
      if (!id) {
        res.status(400).json({ error: 'Invalid product ID.' });
        return;
      }
      const { newStockQty, reason } = req.body as { newStockQty?: number; reason?: string };
      if (typeof newStockQty !== 'number' || !Number.isFinite(newStockQty) || newStockQty < 0) {
        res.status(400).json({ error: 'Valid non-negative stock quantity is required.' });
        return;
      }

      const updated = await db.transaction(async (tx) => {
        const [prod] = await tx.select().from(products).where(eq(products.id, id)).limit(1);
        if (!prod) throw new Error('Product not found.');
        const changeQty = Math.floor(newStockQty) - prod.stockQty;
        const [saved] = await tx
          .update(products)
          .set({
            stockQty: Math.floor(newStockQty),
            isAvailable: Math.floor(newStockQty) > 0,
            isDemoData: false,
            updatedAt: new Date(),
          })
          .where(eq(products.id, id))
          .returning();
        await tx.insert(stockMovements).values({
          productId: id,
          changeQty,
          previousQty: prod.stockQty,
          newQty: Math.floor(newStockQty),
          reason: (reason || 'Manual Admin Stock Adjustment').trim(),
          performedBy: req.dbUser?.email || 'admin',
        });
        return saved;
      });
      res.json({ product: updated });
    } catch (error) {
      console.error('Stock adjustment error:', error);
      res.status(400).json({ error: error instanceof Error ? error.message : 'Stock adjustment failed.' });
    }
  });

  app.patch('/api/admin/custom-cakes/:id', requireAdmin, async (req, res) => {
    try {
      const id = parsePositiveInt(req.params['id']);
      if (!id) {
        res.status(400).json({ error: 'Invalid custom cake booking ID.' });
        return;
      }
      const { status, quotedPriceInr, adminNotes } = req.body as {
        status?: string;
        quotedPriceInr?: number;
        adminNotes?: string;
      };
      const [updated] = await db
        .update(customCakeBookings)
        .set({
          ...(status !== undefined && { status }),
          ...(quotedPriceInr !== undefined && { quotedPriceInr: Number(quotedPriceInr) }),
          ...(adminNotes !== undefined && { adminNotes }),
        })
        .where(eq(customCakeBookings.id, id))
        .returning();

      if (!updated) {
        res.status(404).json({ error: 'Custom cake booking not found.' });
        return;
      }

      const settings = await getActiveSettings();
      if (updated.customerEmail) {
        await dispatchEmailNotification({
          to: updated.customerEmail,
          subject: `Custom Cake Booking ${updated.bookingCode} Update`,
          html: `<p>Your custom cake booking (${escapeHtml(updated.bookingCode)}) status is now <strong>${escapeHtml(updated.status)}</strong>${
            updated.quotedPriceInr ? ` with quoted price <strong>₹${updated.quotedPriceInr}</strong>` : ''
          }.</p>`,
          eventType: 'custom_cake_update',
          referenceCode: updated.bookingCode,
        }).catch((e: unknown) => console.error('Custom cake update email failed:', e));
      }

      const waMsg = `JDB Bakery Custom Cake ${updated.bookingCode} Update: Status ${updated.status}${
        updated.quotedPriceInr ? `, Quoted Price: ₹${updated.quotedPriceInr}` : ''
      }. ${updated.adminNotes || ''}`;

      res.json({
        booking: updated,
        whatsappUrl: buildWhatsappClickToChat(updated.customerPhone, waMsg),
        businessWhatsapp: settings.whatsappNumber,
      });
    } catch (error) {
      console.error('Custom cake admin update error:', error);
      res.status(500).json({ error: 'Failed to update custom cake booking.' });
    }
  });

  app.post('/api/admin/coupons', requireAdmin, async (req, res) => {
    try {
      const { code, discountType, discountValue, minOrderInr, maxDiscountInr } = req.body as {
        code?: string;
        discountType?: string;
        discountValue?: number;
        minOrderInr?: number;
        maxDiscountInr?: number;
      };
      if (!code?.trim() || !discountValue) {
        res.status(400).json({ error: 'Coupon code and discount value are required.' });
        return;
      }
      const [created] = await db
        .insert(coupons)
        .values({
          code: code.trim().toUpperCase(),
          discountType: discountType === 'flat' ? 'flat' : 'percent',
          discountValue: Number(discountValue),
          minOrderInr: Number(minOrderInr || 0),
          maxDiscountInr: Number(maxDiscountInr || 500),
          isActive: true,
        })
        .returning();
      res.status(201).json({ coupon: created });
    } catch (error) {
      console.error('Create coupon error:', error);
      res.status(500).json({ error: 'Failed to create coupon.' });
    }
  });

  app.delete('/api/admin/coupons/:id', requireAdmin, async (req, res) => {
    try {
      await db.delete(coupons).where(eq(coupons.id, Number(req.params['id'])));
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to delete coupon.' });
    }
  });

  app.post('/api/admin/promotions', requireAdmin, async (req, res) => {
    try {
      const {
        titleEn,
        titleTe,
        titleHi,
        subtitle,
        promoType,
        bannerImageUrl,
        svgBannerData,
        badgeText,
        startsAt,
        endsAt,
        showOnTv,
      } = req.body as Record<string, unknown>;
      if (!titleEn || !subtitle) {
        res.status(400).json({ error: 'Promotion title and subtitle are required.' });
        return;
      }
      const [created] = await db
        .insert(promotions)
        .values({
          titleEn: String(titleEn),
          titleTe: String(titleTe || titleEn),
          titleHi: String(titleHi || titleEn),
          subtitle: String(subtitle),
          promoType: String(promoType || 'combo'),
          bannerImageUrl: String(bannerImageUrl || ''),
          svgBannerData: String(svgBannerData || ''),
          badgeText: String(badgeText || 'Special Offer'),
          startsAt: String(startsAt || new Date().toISOString().slice(0, 10)),
          endsAt: String(endsAt || '2027-12-31'),
          isActive: true,
          showOnTv: Boolean(showOnTv ?? true),
        })
        .returning();
      res.status(201).json({ promotion: created });
    } catch (error) {
      console.error('Create promotion error:', error);
      res.status(500).json({ error: 'Failed to create promotion.' });
    }
  });

  app.delete('/api/admin/promotions/:id', requireAdmin, async (req, res) => {
    try {
      await db.delete(promotions).where(eq(promotions.id, Number(req.params['id'])));
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to delete promotion.' });
    }
  });

  app.patch('/api/admin/settings', requireAdmin, async (req, res) => {
    try {
      const current = await getActiveSettings();
      const body = req.body as Record<string, unknown>;
      const [updated] = await db
        .update(businessSettings)
        .set({
          ...(body['shopName'] !== undefined && { shopName: String(body['shopName']) }),
          ...(body['tagline'] !== undefined && { tagline: String(body['tagline']) }),
          ...(body['ownerName'] !== undefined && { ownerName: String(body['ownerName']) }),
          ...(body['shopAddress'] !== undefined && { shopAddress: String(body['shopAddress']) }),
          ...(body['nearbyLandmarks'] !== undefined && {
            nearbyLandmarks: String(body['nearbyLandmarks']),
          }),
          ...(body['googleMapsUrl'] !== undefined && { googleMapsUrl: String(body['googleMapsUrl']) }),
          ...(body['shopLat'] !== undefined && { shopLat: Number(body['shopLat']) }),
          ...(body['shopLng'] !== undefined && { shopLng: Number(body['shopLng']) }),
          ...(body['freeDeliveryRadiusKm'] !== undefined && {
            freeDeliveryRadiusKm: Number(body['freeDeliveryRadiusKm']),
          }),
          ...(body['extraKmRateInr'] !== undefined && {
            extraKmRateInr: Number(body['extraKmRateInr']),
          }),
          ...(body['whatsappNumber'] !== undefined && {
            whatsappNumber: String(body['whatsappNumber']),
          }),
          ...(body['businessEmail'] !== undefined && { businessEmail: String(body['businessEmail']) }),
          ...(body['openingHours'] !== undefined && { openingHours: String(body['openingHours']) }),
          ...(body['gstPercent'] !== undefined && { gstPercent: Number(body['gstPercent']) }),
          ...(body['codEnabled'] !== undefined && { codEnabled: Boolean(body['codEnabled']) }),
          ...(body['announcementText'] !== undefined && {
            announcementText: String(body['announcementText']),
          }),
          updatedAt: new Date(),
        })
        .where(eq(businessSettings.id, current.id))
        .returning();
      res.json({ settings: updated });
    } catch (error) {
      console.error('Update settings error:', error);
      res.status(500).json({ error: 'Failed to update business settings.' });
    }
  });

  app.post('/api/admin/send-daily-summary', requireAdmin, async (_req, res) => {
    try {
      const settings = await getActiveSettings();
      const todayStr = new Date().toISOString().slice(0, 10);
      const allOrders = await db.select().from(orders);
      const todaysOrders = allOrders.filter(
        (o) => o.status !== 'cancelled' && new Date(o.createdAt).toISOString().slice(0, 10) === todayStr,
      );
      const total = todaysOrders.reduce((s, o) => s + o.totalInr, 0);
      const emailRes = await dispatchEmailNotification({
        to: settings.businessEmail,
        subject: `JDB Bakery Daily Sales Summary (${todayStr}) — ₹${total}`,
        html: `<h2>Daily Sales Summary (${todayStr})</h2><p>Orders today: <strong>${todaysOrders.length}</strong></p><p>Total Revenue: <strong>₹${total}</strong></p>`,
        eventType: 'daily_sales_summary',
        referenceCode: todayStr,
      });
      res.json({ result: emailRes, todaysCount: todaysOrders.length, todaysTotal: total });
    } catch (error) {
      console.error('Daily summary error:', error);
      res.status(500).json({ error: 'Failed to generate daily summary.' });
    }
  });

  // Ensure unused import warning is clean
  void sql;

  // Unknown /api/* paths must return a JSON 404, never the SPA index.html (the storefront can't parse it).
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  const isProd = process.env['NODE_ENV'] === 'production' || process.argv.includes('--prod');
  const isVercel = Boolean(process.env['VERCEL']);

  if (!isVercel) {
    if (!isProd) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.resolve(__dirname, 'dist');
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const e = err as { type?: string };
    if (e?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Upload is too large. Please use a smaller image.' });
      return;
    }
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Malformed request body.' });
      return;
    }
    console.error('Unhandled Express API error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Unexpected server error occurred.' });
    }
  });

  return app;
}

let cachedAppPromise: Promise<express.Express> | null = null;
export function getApp() {
  if (!cachedAppPromise) {
    cachedAppPromise = createApp();
  }
  return cachedAppPromise;
}

if (!process.env['VERCEL']) {
  void getApp().then((app) => {
    const port = Number(process.env['PORT']) || 3000;
    app.listen(port, '0.0.0.0', () => {
      console.log(`JDB Bakery server running on http://0.0.0.0:${port}`);
    });
  });
}

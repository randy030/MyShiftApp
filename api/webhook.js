import crypto from 'node:crypto';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

// ==========================================
// TEA TOP LINE 接單 V3.8.5 奶茶加10元升級鮮奶辨識版
// 班表 LINE 通知 + 查ID + 飲料訂單解析
//
// 目前功能：
// 1. 保留班表 APP 主動 LINE Push
// 2. 保留「查ID / MYID」
// 3. 點餐訊息解析與 Firestore 草稿保存
// 4. 辨識完整時建立正式訂單，資料不足時依現有真人接手流程處理
// ==========================================

const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;
const CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET;

let firebaseAdminApp = null;
let firebaseAdminAuth = null;
let firestoreDb = null;

function getFirebaseAdminApp() {
  if (firebaseAdminApp) return firebaseAdminApp;

  if (getApps().length > 0) {
    firebaseAdminApp = getApps()[0];
    return firebaseAdminApp;
  }

  const rawServiceAccount =
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

  if (!rawServiceAccount) {
    throw new Error(
      '缺少 FIREBASE_SERVICE_ACCOUNT_JSON'
    );
  }

  let serviceAccount;

  try {
    serviceAccount = JSON.parse(rawServiceAccount);
  } catch (error) {
    console.error(
      'FIREBASE_SERVICE_ACCOUNT_JSON 解析失敗',
      error
    );
    throw new Error(
      'FIREBASE_SERVICE_ACCOUNT_JSON 格式錯誤'
    );
  }

  firebaseAdminApp = initializeApp({
    credential: cert(serviceAccount),
  });

  return firebaseAdminApp;
}

function getFirebaseAdminAuth() {
  if (firebaseAdminAuth) return firebaseAdminAuth;

  firebaseAdminAuth =
    getAdminAuth(getFirebaseAdminApp());

  return firebaseAdminAuth;
}

function getFirestoreDb() {
  if (firestoreDb) return firestoreDb;

  firestoreDb =
    getFirestore(getFirebaseAdminApp());

  return firestoreDb;
}

async function verifyFirebaseRequest(req) {
  const authorization =
    String(req.headers.authorization || '');

  if (!authorization.startsWith('Bearer ')) {
    return {
      ok: false,
      status: 401,
      error: 'Missing Firebase ID Token',
    };
  }

  const idToken =
    authorization.slice('Bearer '.length).trim();

  if (!idToken) {
    return {
      ok: false,
      status: 401,
      error: 'Missing Firebase ID Token',
    };
  }

  try {
    const adminAuth = getFirebaseAdminAuth();
    const decodedToken =
      await adminAuth.verifyIdToken(idToken);

    if (!decodedToken.uid) {
      return {
        ok: false,
        status: 401,
        error: 'Invalid Firebase User',
      };
    }

    if (
      decodedToken.email &&
      decodedToken.email_verified === false
    ) {
      return {
        ok: false,
        status: 403,
        error: 'Email Not Verified',
      };
    }

    return {
      ok: true,
      user: decodedToken,
    };

  } catch (error) {
    console.error(
      'Firebase ID Token 驗證失敗:',
      error?.message || error
    );

    return {
      ok: false,
      status: 401,
      error: 'Invalid Firebase ID Token',
    };
  }
}

// ==========================================
// V3.0 Firestore 訂單草稿
// ==========================================

function serializeDraftsForFirestore(drafts) {
  return drafts.map((draft, draftIndex) => {
    const serializedItems =
      (draft.items || []).map((item, itemIndex) => {
        const basePrice =
          Number(item.basePrice ?? item.price ?? 0);

        const toppings =
          Array.isArray(item.toppings)
            ? item.toppings.map(topping => ({
                name: topping.name || '',
                qty: Number(topping.qty || 0),
                unitPrice:
                  Number(topping.unitPrice || 0),
                subtotal:
                  Number(topping.unitPrice || 0) *
                  Number(topping.qty || 0),
              }))
            : [];

        const toppingTotal =
          toppings.reduce(
            (sum, topping) =>
              sum + topping.subtotal,
            0
          );

        const specialRequests =
          Array.isArray(item.specialRequests)
            ? item.specialRequests
            : [];

        const requestTotal =
          specialRequestsTotal(
            specialRequests
          );

        const unitFinalPrice =
          basePrice +
          toppingTotal +
          requestTotal;

        return {
          itemIndex,
          productId: item.productId || '',
          name: item.name || '',
          qty: Number(item.qty || 0),
          size: item.size || '',
          sugar: item.sugar || '',
          ice: item.ice || '',
          temp: item.temp || '',

          basePrice,
          price: basePrice,

          toppings,
          toppingsTotal: toppingTotal,
          unitFinalPrice,

          specialRequests,
          specialRequestsTotal:
            requestTotal,

          subtotal:
            unitFinalPrice *
            Number(item.qty || 0),

          issues: Array.isArray(item.issues)
            ? item.issues
            : [],
        };
      });

    const promotion =
      calculatePromotionForItems(
        serializedItems
      );

    const originalTotal =
      serializedItems.reduce(
        (sum, item) =>
          sum + item.subtotal,
        0
      );

    return {
      draftIndex,
      fulfillment: draft.fulfillment || '未指定',
      time: draft.time || '未指定',
      address: draft.address || '',
      phone: draft.phone || '',
      contactName: draft.contactName || '',
      deliveryNote: draft.deliveryNote || '',
      items: serializedItems,

      drinkCount: promotion.drinkCount,
      originalTotal,
      promotion,
      discountAmount:
        promotion.discountAmount,
      finalTotal:
        originalTotal -
        promotion.discountAmount,
    };
  });
}

function calculatePromotionForItems(items) {
  const cups = [];

  for (const item of items || []) {
    const qty = Number(item.qty || 0);
    const basePrice =
      Number(item.basePrice ?? item.price ?? 0);
    const toppingTotal =
      Number(
        item.toppingsTotal ??
        toppingsTotal(item.toppings)
      );

    const requestTotal =
      Number(
        item.specialRequestsTotal ??
        specialRequestsTotal(
          item.specialRequests
        )
      );

    const unitFinalPrice =
      basePrice +
      toppingTotal +
      requestTotal;

    for (let i = 0; i < qty; i++) {
      cups.push({
        productId: item.productId || '',
        name: item.name || '',
        size: item.size || '',
        basePrice,
        toppings:
          Array.isArray(item.toppings)
            ? item.toppings
            : [],
        toppingsTotal: toppingTotal,
        unitFinalPrice,
      });
    }
  }

  const drinkCount = cups.length;
  const freeDrinkCount =
    Math.floor(drinkCount / 11);

  const sorted =
    [...cups].sort(
      (a, b) =>
        a.unitFinalPrice -
        b.unitFinalPrice
    );

  const discountItems =
    sorted
      .slice(0, freeDrinkCount)
      .map((cup, index) => ({
        rewardIndex: index + 1,
        productId: cup.productId,
        name: cup.name,
        size: cup.size,
        basePrice: cup.basePrice,
        toppings: cup.toppings,
        toppingsTotal: cup.toppingsTotal,
        unitFinalPrice: cup.unitFinalPrice,
      }));

  const discountAmount =
    discountItems.reduce(
      (sum, item) =>
        sum + item.unitFinalPrice,
      0
    );

  return {
    type: 'buy10get1',
    drinkCount,
    freeDrinkCount,
    discountAmount,
    discountItems,
    shouldRemindAddOne:
      drinkCount > 0 &&
      drinkCount % 11 === 10,
    nextRewardAt:
      drinkCount > 0 &&
      drinkCount % 11 === 10
        ? drinkCount + 1
        : (Math.floor(drinkCount / 11) + 1) * 11,
  };
}

function calculatePromotion(drafts) {
  const perDraft = (drafts || []).map(
    (draft, draftIndex) => {
      const promo =
        calculatePromotionForItems(
          draft.items || []
        );

      return {
        draftIndex,
        fulfillment:
          draft.fulfillment || '未指定',
        address: draft.address || '',
        time: draft.time || '未指定',
        ...promo,
      };
    }
  );

  const freeDrinkCount =
    perDraft.reduce(
      (sum, promo) =>
        sum + promo.freeDrinkCount,
      0
    );

  const discountAmount =
    perDraft.reduce(
      (sum, promo) =>
        sum + promo.discountAmount,
      0
    );

  const discountItems =
    perDraft.flatMap(promo =>
      (promo.discountItems || []).map(item => ({
        ...item,
        draftIndex: promo.draftIndex,
      }))
    );

  return {
    type: 'buy10get1',
    freeDrinkCount,
    discountAmount,
    discountItems,
    shouldRemindAddOne:
      perDraft.some(
        promo => promo.shouldRemindAddOne
      ),
    perDraft,
  };
}

function summarizeDrafts(drafts) {
  let drinkCount = 0;
  let originalTotal = 0;
  let hasIssue = false;

  for (const draft of drafts) {
    if (
      draft.fulfillment === '未指定' ||
      (draft.fulfillment === '外送' && !draft.address)
    ) {
      hasIssue = true;
    }

    for (const item of draft.items || []) {
      const qty = Number(item.qty || 0);
      const basePrice =
        Number(item.basePrice ?? item.price ?? 0);
      const toppingTotal =
        Number(
          item.toppingsTotal ??
          toppingsTotal(item.toppings)
        );

      const requestTotal =
        Number(
          item.specialRequestsTotal ??
          specialRequestsTotal(
            item.specialRequests
          )
        );

      const unitFinalPrice =
        basePrice +
        toppingTotal +
        requestTotal;

      drinkCount += qty;
      originalTotal +=
        qty * unitFinalPrice;

      if (
        Array.isArray(item.issues) &&
        item.issues.length > 0
      ) {
        hasIssue = true;
      }
    }
  }

  const promotion =
    calculatePromotion(drafts);

  return {
    drinkCount,
    originalTotal,
    hasIssue,
    promotion,
    discountAmount:
      promotion.discountAmount,
    finalTotal:
      originalTotal -
      promotion.discountAmount,
  };
}

async function saveOrderDraftToFirestore({
  event,
  lineUserId,
  rawMessage,
  drafts,
}) {
  const db = getFirestoreDb();

  const webhookEventId =
    String(event?.webhookEventId || '');

  const draftRef = webhookEventId
    ? db.collection('orderDrafts')
        .doc(`line_${webhookEventId}`)
    : db.collection('orderDrafts').doc();

  const existing = await draftRef.get();

  if (existing.exists) {
    return {
      draftId: draftRef.id,
      duplicated: true,
    };
  }

  const summary = summarizeDrafts(drafts);

  await draftRef.set({
    schemaVersion: 1,
    source: 'LINE',
    status: 'draft',

    lineUserId,
    webhookEventId:
      webhookEventId || null,
    isRedelivery:
      Boolean(event?.deliveryContext?.isRedelivery),

    rawMessage,

    drafts:
      serializeDraftsForFirestore(drafts),

    drinkCount: summary.drinkCount,
    originalTotal: summary.originalTotal,
    hasIssue: summary.hasIssue,

    promotion: summary.promotion,

    bags: {
      qty: 0,
      unitPrice: 1,
      subtotal: 0,
    },

    discountAmount:
      summary.discountAmount,
    finalTotal:
      summary.finalTotal,

    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });

  return {
    draftId: draftRef.id,
    duplicated: false,
  };
}

// ==========================================
// V3.1 加料主檔
// ==========================================
const TOPPINGS = [
  { name: '珍珠', price: 5, aliases: ['珍珠', '波霸'] },
  { name: '仙草凍', price: 5, aliases: ['仙草凍', '仙草'] },
  { name: '西米露', price: 5, aliases: ['西米露', '西米'] },
  { name: '焙香粉角', price: 10, aliases: ['焙香粉角', '粉角'] },
  { name: '茶凍', price: 10, aliases: ['茶凍'] },
  { name: '紅豆', price: 10, aliases: ['紅豆'] },
  { name: '芋圓', price: 10, aliases: ['芋圓'] },
  { name: '粉粿', price: 10, aliases: ['粉粿'] },
  { name: '寒天', price: 10, aliases: ['寒天'] },
  { name: '椰果', price: 10, aliases: ['椰果'] },
  { name: '桂花凍', price: 15, aliases: ['桂花凍'] },
];


function getBuiltInToppingNames(product) {
  const names = new Set();

  const productTexts = [
    product?.name || '',
    ...(Array.isArray(product?.aliases)
      ? product.aliases
      : [])
  ];

  for (const topping of TOPPINGS) {
    const toppingTerms = [
      topping.name,
      ...(topping.aliases || [])
    ];

    const isBuiltIn =
      productTexts.some(productText =>
        toppingTerms.some(term =>
          productText.includes(term)
        )
      );

    if (isBuiltIn) {
      names.add(topping.name);
    }
  }

  return names;
}

function findToppingsInSegment(segment) {
  const results = [];

  for (const topping of TOPPINGS) {
    let totalQty = 0;

    for (const alias of topping.aliases) {
      const escapedAlias =
        alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

      // 明確雙份語意：
      // 雙份珍珠 / 珍珠雙份 / 兩份珍珠 / 珍珠2份
      const explicitDoublePatterns = [
        new RegExp(`雙份\\s*${escapedAlias}`, 'g'),
        new RegExp(`${escapedAlias}\\s*雙份`, 'g'),
        new RegExp(`兩份\\s*${escapedAlias}`, 'g'),
        new RegExp(`${escapedAlias}\\s*兩份`, 'g'),
        new RegExp(`${escapedAlias}\\s*2份`, 'g'),
        new RegExp(`${escapedAlias}\\s*(?:兩|2)\\s*匙`, 'g'),
        new RegExp(`(?:兩|2)\\s*匙\\s*${escapedAlias}`, 'g'),
      ];

      let explicitQty = 0;

      for (const regex of explicitDoublePatterns) {
        const matches = segment.match(regex);
        if (matches) {
          explicitQty += matches.length * 2;
        }
      }

      if (explicitQty > 0) {
        totalQty += explicitQty;
        continue;
      }

      // 一般加料只算 1 份。
      // 「珍珠*2」由 quantityAround 視為 2 杯，不在這裡當雙份。
      const normalRegex = new RegExp(
        `(?:加)?${escapedAlias}(?!\\s*(?:雙份|兩份|2份|兩匙|2匙))`,
        'g'
      );

      const matches = segment.match(normalRegex);

      if (matches) {
        totalQty += matches.length;
      }
    }

    if (totalQty > 0) {
      results.push({
        name: topping.name,
        qty: totalQty,
        unitPrice: topping.price,
        subtotal: topping.price * totalQty,
      });
    }
  }

  return results;
}

function toppingsTotal(toppings) {
  return (toppings || []).reduce(
    (sum, topping) =>
      sum +
      Number(topping.unitPrice || 0) *
      Number(topping.qty || 0),
    0
  );
}


// ==========================================
// V3.2 LINE 訂單互動 Session
// ==========================================

function getLineSessionRef(lineUserId) {
  return getFirestoreDb()
    .collection('lineOrderSessions')
    .doc(lineUserId);
}

async function setLineSession(lineUserId, data) {
  await getLineSessionRef(lineUserId).set({
    ...data,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
}

async function clearLineSession(lineUserId) {
  await getLineSessionRef(lineUserId).delete().catch(() => {});
}

async function getLineSession(lineUserId) {
  const snap = await getLineSessionRef(lineUserId).get();
  return snap.exists ? snap.data() : null;
}


async function incrementOrderCorrectionAttempt(
  lineUserId,
  draftId
) {
  const ref =
    getLineSessionRef(lineUserId);

  return getFirestoreDb()
    .runTransaction(
      async transaction => {
        const snap =
          await transaction.get(ref);

        const current =
          snap.exists
            ? snap.data() || {}
            : {};

        // 每次修正會產生新草稿 ID，不能用 draftId 判斷是否同一輪。
        // 同一客戶 15 分鐘內連續有辨識缺漏，最多提醒一次，第二次轉人工。
        const nowMs = Date.now();
        const inSameCorrectionWindow =
          current.mode === 'order_correction' &&
          nowMs - Number(current.lastCorrectionAtMs || 0) < 15 * 60 * 1000;
        const nextCount = inSameCorrectionWindow
          ? Number(current.correctionAttemptCount || 0) + 1
          : 1;

        transaction.set(
          ref,
          {
            mode:
              'order_correction',
            draftId,
            correctionAttemptCount:
              nextCount,
            lastCorrectionAtMs: nowMs,
            updatedAt:
              FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return nextCount;
      }
    );
}

const HUMAN_HANDOFF_IDLE_MINUTES = 15;
const HUMAN_HANDOFF_IDLE_MS =
  HUMAN_HANDOFF_IDLE_MINUTES *
  60 *
  1000;

async function setHumanHandoffSession(
  lineUserId,
  orderId,
  draftId
) {
  await setLineSession(
    lineUserId,
    {
      mode:
        'human_handoff',
      orderId,
      draftId,
      handoffStartedAt:
        FieldValue.serverTimestamp(),
      handoffStartedAtMs:
        Date.now(),
      lastCustomerMessageAt:
        FieldValue.serverTimestamp(),
      lastCustomerMessageAtMs:
        Date.now(),
    }
  );
}

function isHumanHandoffStillActive(
  session
) {
  if (
    session?.mode !==
    'human_handoff'
  ) {
    return false;
  }

  const lastMessageAtMs =
    Number(
      session.lastCustomerMessageAtMs ||
      session.handoffStartedAtMs ||
      0
    );

  if (!lastMessageAtMs) {
    return false;
  }

  return (
    Date.now() - lastMessageAtMs
  ) < HUMAN_HANDOFF_IDLE_MS;
}

async function touchHumanHandoffSession(
  lineUserId
) {
  await setLineSession(
    lineUserId,
    {
      lastCustomerMessageAt:
        FieldValue.serverTimestamp(),
      lastCustomerMessageAtMs:
        Date.now(),
    }
  );
}

function buildHumanHandoffCustomerText() {
  return [
    '🙋 已轉真人協助',
    '',
    '這筆訂單先幫您送到店家，',
    '店員會依照您剛才的訊息人工確認。',
    '',
    '後續可直接繼續留言，不用再重打整張訂單。',
    '若 15 分鐘沒有新訊息，之後會自動恢復點餐服務。'
  ].join('\n');
}

async function createHumanReviewOrderFromDraft(
  draftId,
  lineUserId
) {
  const db =
    getFirestoreDb();

  const draftRef =
    db.collection('orderDrafts')
      .doc(draftId);

  const draftSnap =
    await draftRef.get();

  if (!draftSnap.exists) {
    throw new Error(
      '找不到訂單草稿。'
    );
  }

  await draftRef.set(
    {
      hasIssue: false,
      status:
        'ready_for_human_review',
      updatedAt:
        FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  let result;

  try {
    result =
      await createFormalOrderFromDraft(
        draftId,
        lineUserId
      );
  } catch (error) {
    await draftRef.set(
      {
        hasIssue: true,
        status: 'draft',
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    throw error;
  }

  const orderRef =
    db.collection('orders')
      .doc(result.orderId);

  const orderSnap =
    await orderRef.get();

  const orderDoc =
    orderSnap.exists
      ? orderSnap.data() || {}
      : {};

  const nextSubOrders =
    (orderDoc.subOrders || [])
      .map(subOrder => ({
        ...subOrder,
        status:
          '待人工確認',
      }));

  await orderRef.set(
    {
      status:
        '待人工確認',
      requiresHumanReview:
        true,
      humanReviewReason:
        'bot_unresolved_after_two_attempts',
      humanReviewStartedAt:
        FieldValue.serverTimestamp(),
      subOrders:
        nextSubOrders,
      updatedAt:
        FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  await draftRef.set(
    {
      status:
        'human_review',
      orderId:
        result.orderId,
      hasIssue:
        true,
      humanReviewStartedAt:
        FieldValue.serverTimestamp(),
      updatedAt:
        FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  return {
    ...result,
    status:
      '待人工確認',
  };
}

async function notifyStaffForHumanReview(
  orderId
) {
  const db =
    getFirestoreDb();

  const orderRef =
    db.collection('orders')
      .doc(orderId);

  const snap =
    await orderRef.get();

  if (!snap.exists) {
    throw new Error(
      `找不到正式訂單 ${orderId}`
    );
  }

  const orderDoc = {
    id: snap.id,
    ...snap.data()
  };

  const staff =
    await getActiveStaffWithLineIds();

  const targetLineIds =
    [...new Set(
      staff
        .map(member =>
          member.lineUserId
        )
        .filter(Boolean)
    )];

  if (
    targetLineIds.length === 0
  ) {
    return;
  }

  const text = [
    '⚠️【待人工確認訂單】',
    '',
    buildStaffOrderSummary(
      orderDoc
    ).replace(
      '🔔 【新 LINE 訂單】\n',
      ''
    ),
    '',
    '📌 請查看客人原始訊息並人工確認後再處理。'
  ].join('\n').slice(0, 4200);

  await sendLinePush(
    targetLineIds,
    [
      {
        type: 'text',
        text
      }
    ]
  );

  await orderRef.set(
    {
      staffNotificationStatus:
        'sent_human_review',
      staffNotificationAudience:
        'today_working_staff',
      staffNotificationTargetCount:
        targetLineIds.length,
      staffNotificationLineUserIds:
        targetLineIds,
      staffNotifiedAt:
        FieldValue.serverTimestamp(),
      updatedAt:
        FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

function normalizeStoredDrafts(storedDrafts) {
  return (storedDrafts || []).map(draft => ({
    fulfillment: draft.fulfillment || '未指定',
    time: draft.time || '未指定',
    address: draft.address || '',
    phone: draft.phone || '',
    contactName: draft.contactName || '',
    deliveryNote: draft.deliveryNote || '',
    items: (draft.items || []).map(item => ({
      productId: item.productId || '',
      name: item.name || '',
      qty: Number(item.qty || 0),
      size: item.size || '',
      sugar: item.sugar || '',
      ice: item.ice || '',
      temp: item.temp || '冷',
      price: Number(item.basePrice ?? item.price ?? 0),
      basePrice: Number(item.basePrice ?? item.price ?? 0),
      toppings: Array.isArray(item.toppings) ? item.toppings : [],
      toppingsTotal: Number(item.toppingsTotal || 0),
      specialRequests:
        Array.isArray(item.specialRequests)
          ? item.specialRequests
          : [],
      specialRequestsTotal:
        Number(
          item.specialRequestsTotal ??
          specialRequestsTotal(
            item.specialRequests
          )
        ),
      unitFinalPrice: Number(
        item.unitFinalPrice ??
        (
          Number(item.basePrice ?? item.price ?? 0) +
          Number(item.toppingsTotal || 0) +
          Number(
            item.specialRequestsTotal ??
            specialRequestsTotal(
              item.specialRequests
            )
          )
        )
      ),
      issues: Array.isArray(item.issues) ? item.issues : [],
    })),
  }));
}

function mergeDrafts(
  existingDrafts,
  addedDrafts,
  targetDraftIndex = 0
) {
  const normalized =
    normalizeStoredDrafts(existingDrafts);

  const additions =
    normalizeStoredDrafts(
      serializeDraftsForFirestore(addedDrafts)
    );

  if (normalized.length === 0) {
    return additions;
  }

  const safeIndex =
    Math.max(
      0,
      Math.min(
        normalized.length - 1,
        Number(targetDraftIndex || 0)
      )
    );

  const newItems =
    additions.flatMap(
      d => d.items || []
    );

  normalized[safeIndex].items.push(
    ...newItems
  );

  return normalized;
}

async function updateDraftDocument(draftId, drafts, extra = {}) {
  const db = getFirestoreDb();
  const draftRef = db.collection('orderDrafts').doc(draftId);
  const snap = await draftRef.get();

  if (!snap.exists) {
    throw new Error(`找不到草稿 ${draftId}`);
  }

  const summary = summarizeDrafts(drafts);
  const current = snap.data() || {};
  const bagQty = Number(extra.bagQty ?? current.bags?.qty ?? 0);
  const bagUnitPrice = 1;
  const bagSubtotal = bagQty * bagUnitPrice;

  await draftRef.set({
    drafts: serializeDraftsForFirestore(drafts),
    drinkCount: summary.drinkCount,
    originalTotal: summary.originalTotal,
    hasIssue: summary.hasIssue,
    promotion: summary.promotion,
    discountAmount: summary.discountAmount,
    bags: {
      qty: bagQty,
      unitPrice: bagUnitPrice,
      subtotal: bagSubtotal,
    },
    finalTotal: summary.finalTotal + bagSubtotal,
    updatedAt: FieldValue.serverTimestamp(),
    ...extra.fields,
  }, { merge: true });

  return {
    draftId,
    summary,
    bagQty,
    bagSubtotal,
    finalTotal: summary.finalTotal + bagSubtotal,
  };
}

async function getDraftDocument(draftId) {
  const snap = await getFirestoreDb()
    .collection('orderDrafts')
    .doc(draftId)
    .get();

  if (!snap.exists) return null;

  return {
    id: snap.id,
    ...snap.data(),
  };
}

function getTaipeiDateKey() {
  const parts =
    new Intl.DateTimeFormat(
      'en-CA',
      {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }
    ).formatToParts(new Date());

  const values = {};

  for (const part of parts) {
    if (
      part.type === 'year' ||
      part.type === 'month' ||
      part.type === 'day'
    ) {
      values[part.type] = part.value;
    }
  }

  return (
    `${values.year}${values.month}${values.day}`
  );
}

function formatDailyOrderNo(
  fulfillment,
  sequence
) {
  const prefix =
    fulfillment === '外送'
      ? '外送'
      : '自取';

  return (
    `${prefix}${String(sequence).padStart(2, '0')}`
  );
}

function buildFormalSubOrders(draftDoc) {
  const runtimeDrafts =
    normalizeStoredDrafts(
      draftDoc.drafts || []
    );

  return runtimeDrafts.map(
    (draft, draftIndex) => {
      const serialized =
        serializeDraftsForFirestore(
          [draft]
        )[0];

      const promotion =
        calculatePromotionForItems(
          draft.items || []
        );

      const originalTotal =
        (serialized.items || []).reduce(
          (sum, item) =>
            sum + Number(item.subtotal || 0),
          0
        );

      const discountAmount =
        Number(
          promotion.discountAmount || 0
        );

      return {
        subOrderIndex: draftIndex,

        // 內部子訂單識別仍保留，
        // 對客／店員顯示則改用 displayOrderNo。
        subOrderNo:
          `${draftDoc.id}-${draftIndex + 1}`,

        displayOrderNo: '',

        status: '待確認',

        fulfillment:
          serialized.fulfillment || '未指定',
        time:
          serialized.time || '未指定',
        address:
          serialized.address || '',
        phone:
          serialized.phone || '',
        contactName:
          serialized.contactName || '',
        deliveryNote:
          serialized.deliveryNote || '',

        items:
          serialized.items || [],

        drinkCount:
          Number(promotion.drinkCount || 0),

        originalTotal,
        promotion,
        discountAmount,

        finalTotal:
          originalTotal -
          discountAmount,
      };
    }
  );
}

function assignDisplayOrderNos(
  subOrders,
  currentPickupNo,
  currentDeliveryNo
) {
  let pickupNo =
    Number(currentPickupNo || 0);

  let deliveryNo =
    Number(currentDeliveryNo || 0);

  const numbered =
    subOrders.map(subOrder => {
      if (
        subOrder.fulfillment === '外送'
      ) {
        deliveryNo += 1;

        return {
          ...subOrder,
          displayOrderNo:
            formatDailyOrderNo(
              '外送',
              deliveryNo
            ),
        };
      }

      pickupNo += 1;

      return {
        ...subOrder,
        displayOrderNo:
          formatDailyOrderNo(
            '自取',
            pickupNo
          ),
      };
    });

  return {
    subOrders: numbered,
    pickupNo,
    deliveryNo,
  };
}

async function createFormalOrderFromDraft(
  draftId,
  lineUserId
) {
  const db = getFirestoreDb();

  const draftRef =
    db.collection('orderDrafts')
      .doc(draftId);

  // Firestore 內部正式訂單 ID 繼續沿用 draftId，
  // 避免 LINE 重送 confirm 時重複建立。
  const orderRef =
    db.collection('orders')
      .doc(draftId);

  const dateKey =
    getTaipeiDateKey();

  // 每天一份計數器：
  // orderCounters/20260823
  // pickupNo、deliveryNo 各自獨立累加。
  const counterRef =
    db.collection('orderCounters')
      .doc(dateKey);

  return db.runTransaction(
    async transaction => {
      const draftSnap =
        await transaction.get(draftRef);

      const orderSnap =
        await transaction.get(orderRef);

      if (!draftSnap.exists) {
        throw new Error(
          `找不到草稿 ${draftId}`
        );
      }

      // Idempotency：
      // 已經建立過的正式訂單不再取新流水號。
      if (orderSnap.exists) {
        const existing =
          orderSnap.data() || {};

        const existingSubOrders =
          Array.isArray(existing.subOrders)
            ? existing.subOrders
            : [];

        return {
          orderId: orderRef.id,
          duplicated: true,
          status:
            existing.status || '待確認',
          subOrderCount:
            existingSubOrders.length,
          finalTotal:
            Number(
              existing.finalTotal || 0
            ),
          displayOrderNos:
            existingSubOrders
              .map(
                sub =>
                  sub.displayOrderNo || ''
              )
              .filter(Boolean),
        };
      }

      const draftDoc = {
        id: draftSnap.id,
        ...draftSnap.data(),
      };

      if (
        draftDoc.status === 'cancelled'
      ) {
        throw new Error(
          '這份草稿已取消，不能建立正式訂單。'
        );
      }

      if (
        draftDoc.hasIssue === true
      ) {
        throw new Error(
          '這份草稿仍有未完成欄位，不能建立正式訂單。'
        );
      }

      const baseSubOrders =
        buildFormalSubOrders(
          draftDoc
        );

      if (baseSubOrders.length === 0) {
        throw new Error(
          '草稿內沒有可建立的訂單。'
        );
      }

      // 讀取今天的自取／外送流水號。
      // transaction 可避免同時間兩位客人拿到同一編號。
      const counterSnap =
        await transaction.get(counterRef);

      const counterData =
        counterSnap.exists
          ? counterSnap.data() || {}
          : {};

      const numbered =
        assignDisplayOrderNos(
          baseSubOrders,
          counterData.pickupNo || 0,
          counterData.deliveryNo || 0
        );

      const subOrders =
        numbered.subOrders;

      const originalTotal =
        subOrders.reduce(
          (sum, order) =>
            sum +
            Number(order.originalTotal || 0),
          0
        );

      const discountAmount =
        subOrders.reduce(
          (sum, order) =>
            sum +
            Number(order.discountAmount || 0),
          0
        );

      const drinkCount =
        subOrders.reduce(
          (sum, order) =>
            sum +
            Number(order.drinkCount || 0),
          0
        );

      const bagQty =
        Number(
          draftDoc.bags?.qty || 0
        );

      const bagUnitPrice =
        Number(
          draftDoc.bags?.unitPrice || 1
        );

      const bagSubtotal =
        bagQty * bagUnitPrice;

      const finalTotal =
        originalTotal -
        discountAmount +
        bagSubtotal;

      const displayOrderNos =
        subOrders
          .map(
            subOrder =>
              subOrder.displayOrderNo
          )
          .filter(Boolean);

      const formalOrder = {
        schemaVersion: 2,
        source: 'LINE',

        status: '待確認',

        // 內部 ID
        orderId: orderRef.id,
        draftId,

        // 對客／店員顯示編號
        displayOrderNo:
          displayOrderNos.length === 1
            ? displayOrderNos[0]
            : displayOrderNos.join('、'),

        displayOrderNos,
        orderDateKey: dateKey,

        lineUserId:
          lineUserId ||
          draftDoc.lineUserId ||
          '',

        rawMessage:
          draftDoc.rawMessage || '',

        subOrders,
        subOrderCount:
          subOrders.length,

        drinkCount,
        originalTotal,
        discountAmount,

        bags: {
          qty: bagQty,
          unitPrice: bagUnitPrice,
          subtotal: bagSubtotal,
        },

        finalTotal,

        staffNotificationStatus:
          'not_sent',

        // V3.5：訂單狀態歷程。
        // 使用固定毫秒時間，方便直接放入陣列內保存。
        statusHistory: [
          {
            fromStatus: '',
            toStatus: '待確認',
            changedByUid: '',
            changedByName: '客人',
            changedByRole: 'customer',
            source: 'LINE',
            changedAtMs: Date.now(),
          }
        ],

        createdAt:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      };

      // 同一 transaction 更新計數器，
      // 確保流水號不重複。
      transaction.set(
        counterRef,
        {
          dateKey,
          pickupNo:
            numbered.pickupNo,
          deliveryNo:
            numbered.deliveryNo,
          updatedAt:
            FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      transaction.set(
        orderRef,
        formalOrder
      );

      transaction.set(
        draftRef,
        {
          status: 'formalized',
          orderId: orderRef.id,
          displayOrderNo:
            formalOrder.displayOrderNo,
          displayOrderNos,
          orderDateKey: dateKey,
          formalizedAt:
            FieldValue.serverTimestamp(),
          updatedAt:
            FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      return {
        orderId: orderRef.id,
        duplicated: false,
        status: '待確認',
        subOrderCount:
          subOrders.length,
        finalTotal,
        displayOrderNos,
      };
    }
  );
}

function buildFormalOrderCreatedText(result) {
  const displayNos =
    Array.isArray(result.displayOrderNos)
      ? result.displayOrderNos
      : [];

  const numberLines =
    displayNos.length <= 1
      ? [
          `🧾 訂單編號：${
            displayNos[0] ||
            result.orderId
          }`
        ]
      : [
          '🧾 訂單編號：',
          ...displayNos.map(
            no => `・${no}`
          )
        ];

  return [
    result.duplicated
      ? '✅ 這筆正式訂單已經建立過，不會重複新增。'
      : '✅ 訂單已正式送出！',
    '',
    ...numberLines,
    `📦 訂單數：${result.subOrderCount}`,
    `💰 應收：$${result.finalTotal}`,
    `📌 狀態：${result.status}`,
    '',
    result.duplicated
      ? '店家端已保留原本的正式訂單，不會重複建立。'
      : '已通知店員確認接單，接受後會再通知您。'
  ].join('\n');
}

function getShiftUsersCollection() {
  return getFirestoreDb()
    .collection('artifacts')
    .doc('team-shift-pc-v1')
    .collection('public')
    .doc('data')
    .collection('users');
}

function getTaipeiDateString() {
  const parts =
    new Intl.DateTimeFormat(
      'en-CA',
      {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }
    ).formatToParts(new Date());

  const values = {};

  for (const part of parts) {
    if (
      part.type === 'year' ||
      part.type === 'month' ||
      part.type === 'day'
    ) {
      values[part.type] = part.value;
    }
  }

  return (
    `${values.year}-${values.month}-${values.day}`
  );
}

async function getActiveStaffWithLineIds() {
  const db = getFirestoreDb();

  const todayStr =
    getTaipeiDateString();

  const usersSnap =
    await getShiftUsersCollection().get();

  const shiftRef =
    db.collection('artifacts')
      .doc('team-shift-pc-v1')
      .collection('public')
      .doc('data')
      .collection('shifts')
      .doc(todayStr);

  const shiftSnap =
    await shiftRef.get();

  const shiftData =
    shiftSnap.exists
      ? shiftSnap.data() || {}
      : {};

  // 今日若設定店休，不發接單通知。
  if (shiftData.isClosed === true) {
    return [];
  }

  const assignments =
    Array.isArray(shiftData.assignments)
      ? shiftData.assignments
      : [];

  const leaveUidSet =
    new Set(
      assignments
        .filter(
          assignment =>
            assignment?.type === 'LEAVE'
        )
        .map(
          assignment =>
            assignment?.uid
        )
        .filter(Boolean)
    );

  const staff = [];

  usersSnap.forEach(docSnap => {
    const data = docSnap.data() || {};

    const uid =
      data.uid || docSnap.id;

    // 方案 B：
    // 1. 在職
    // 2. 非唯讀帳號
    // 3. 有 LINE User ID
    // 4. 今天沒有標示 LEAVE
    //
    // 依目前班表邏輯：
    // 未標休假者預設為上班。
    if (
      data.isResigned === true ||
      data.isViewer === true ||
      !data.lineUserId ||
      leaveUidSet.has(uid)
    ) {
      return;
    }

    staff.push({
      uid,
      name:
        data.name ||
        data.displayName ||
        '店員',
      role: data.role || '',
      isAdmin:
        data.isAdmin === true,
      isManager:
        data.isManager === true,
      lineUserId:
        String(data.lineUserId).trim(),
      workDate: todayStr,
    });
  });

  const unique = new Map();

  for (const member of staff) {
    if (!member.lineUserId) continue;

    if (!unique.has(member.lineUserId)) {
      unique.set(
        member.lineUserId,
        member
      );
    }
  }

  return [...unique.values()];
}

async function findActiveStaffByLineUserId(
  lineUserId
) {
  if (!lineUserId) return null;

  const staff =
    await getActiveStaffWithLineIds();

  return (
    staff.find(
      member =>
        member.lineUserId === lineUserId
    ) || null
  );
}


function storeOrderSettingsRef() {
  return getFirestoreDb()
    .collection('storeOrderSettings')
    .doc('current');
}

function getTaipeiNowParts() {
  const now = new Date();

  const parts =
    new Intl.DateTimeFormat(
      'en-CA',
      {
        timeZone: 'Asia/Taipei',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }
    ).formatToParts(now);

  const values = {};

  for (const part of parts) {
    if (
      [
        'year',
        'month',
        'day',
        'hour',
        'minute'
      ].includes(part.type)
    ) {
      values[part.type] = part.value;
    }
  }

  return {
    ...values,
    dateKey:
      `${values.year}-${values.month}-${values.day}`,
    nowMs:
      Date.now(),
  };
}

function getTaipeiNextMidnightMs() {
  const parts =
    getTaipeiNowParts();

  // 台灣固定 UTC+8，建立「明日 00:00」的 UTC 時間。
  const utcMs =
    Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      16,
      0,
      0,
      0
    );

  return utcMs;
}

function formatTaipeiTime(ms) {
  if (!ms) return '';

  return new Intl.DateTimeFormat(
    'zh-TW',
    {
      timeZone: 'Asia/Taipei',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }
  ).format(new Date(ms));
}

async function getTodayShiftState() {
  const db = getFirestoreDb();
  const todayStr =
    getTaipeiDateString();

  const snap =
    await db.collection('artifacts')
      .doc('team-shift-pc-v1')
      .collection('public')
      .doc('data')
      .collection('shifts')
      .doc(todayStr)
      .get();

  const data =
    snap.exists
      ? snap.data() || {}
      : {};

  return {
    dateKey: todayStr,
    isClosed:
      data.isClosed === true,
    shiftData: data,
  };
}

async function getOrderAcceptanceState() {
  const shiftState =
    await getTodayShiftState();

  if (shiftState.isClosed) {
    return {
      acceptingOrders: false,
      source: 'shift_closed',
      reason: '今日班表設定為店休',
      resumeAtMs: null,
      dateKey:
        shiftState.dateKey,
    };
  }

  const ref =
    storeOrderSettingsRef();

  const snap =
    await ref.get();

  if (!snap.exists) {
    return {
      acceptingOrders: true,
      source: 'default',
      reason: '',
      resumeAtMs: null,
      dateKey:
        shiftState.dateKey,
    };
  }

  const data =
    snap.data() || {};

  const resumeAtMs =
    Number(data.resumeAtMs || 0);

  if (
    data.acceptingOrders === false &&
    resumeAtMs > 0 &&
    Date.now() >= resumeAtMs
  ) {
    await ref.set(
      {
        acceptingOrders: true,
        pauseMode: '',
        pauseReason: '',
        resumeAtMs: 0,
        autoResumedAt:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      acceptingOrders: true,
      source: 'auto_resumed',
      reason: '',
      resumeAtMs: 0,
      dateKey:
        shiftState.dateKey,
    };
  }

  return {
    acceptingOrders:
      data.acceptingOrders !== false,
    source:
      data.acceptingOrders === false
        ? 'manual_pause'
        : 'manual_open',
    reason:
      data.pauseReason || '',
    pauseMode:
      data.pauseMode || '',
    pausedByName:
      data.pausedByName || '',
    resumeAtMs:
      resumeAtMs || null,
    dateKey:
      shiftState.dateKey,
  };
}

function buildCustomerClosedMessage(state) {
  if (
    state.source ===
    'shift_closed'
  ) {
    return [
      '🏪 今日暫停 LINE 接單',
      '',
      '今日門市班表設定為店休，目前無法建立新的 LINE 訂單。',
      '已成立的訂單不受影響。'
    ].join('\n');
  }

  const lines = [
    '⏸️ LINE 點餐目前暫停接單',
    ''
  ];

  if (state.reason) {
    lines.push(
      `原因：${state.reason}`
    );
  }

  if (state.resumeAtMs) {
    lines.push(
      `預計恢復：${formatTaipeiTime(state.resumeAtMs)}`
    );
  }

  lines.push('');
  lines.push(
    '目前不接受新的訂單，已成立的訂單仍會正常處理。'
  );

  return lines.join('\n');
}

function makeOrderControlMessage(state) {
  let text;

  if (
    state.source ===
    'shift_closed'
  ) {
    text = [
      '🏪 LINE 接單控制',
      '',
      '目前狀態：🔴 班表店休',
      '今日班表 isClosed = true。',
      '',
      '店員不能從 LINE 解除班表店休；請先由管理員在班表解除店休。'
    ].join('\n');

    return {
      type: 'text',
      text
    };
  }

  if (state.acceptingOrders) {
    text = [
      '🏪 LINE 接單控制',
      '',
      '目前狀態：🟢 正常接單',
      '',
      '只有今天上班的人員可以操作。'
    ].join('\n');
  } else {
    text = [
      '🏪 LINE 接單控制',
      '',
      '目前狀態：🔴 暫停接單',
      state.reason
        ? `原因：${state.reason}`
        : '',
      state.pausedByName
        ? `操作人：${state.pausedByName}`
        : '',
      state.resumeAtMs
        ? `預計恢復：${formatTaipeiTime(state.resumeAtMs)}`
        : '',
    ].filter(Boolean).join('\n');
  }

  return {
    type: 'text',
    text,
    quickReply: {
      items: [
        {
          type: 'action',
          action: {
            type: 'postback',
            label: '⏱ 暫停30分',
            data: 'store_pause|30',
            displayText:
              '暫停LINE接單30分鐘'
          }
        },
        {
          type: 'action',
          action: {
            type: 'postback',
            label: '⏱ 暫停1小時',
            data: 'store_pause|60',
            displayText:
              '暫停LINE接單1小時'
          }
        },
        {
          type: 'action',
          action: {
            type: 'postback',
            label: '🌙 今日停止',
            data: 'store_pause|today',
            displayText:
              '今日停止LINE接單'
          }
        },
        {
          type: 'action',
          action: {
            type: 'postback',
            label: '🟢 恢復接單',
            data: 'store_resume',
            displayText:
              '恢復LINE接單'
          }
        }
      ]
    }
  };
}

async function notifyOtherWorkingStaff(
  actorLineUserId,
  text
) {
  const staff =
    await getActiveStaffWithLineIds();

  const targetIds =
    [...new Set(
      staff
        .map(
          member =>
            member.lineUserId
        )
        .filter(
          id =>
            id &&
            id !== actorLineUserId
        )
    )];

  if (
    targetIds.length === 0
  ) {
    return;
  }

  try {
    await sendLinePush(
      targetIds,
      [{
        type: 'text',
        text
      }]
    );
  } catch (error) {
    console.error(
      '接單狀態廣播失敗',
      error
    );
  }
}

async function pauseStoreOrders(
  staff,
  mode
) {
  const shiftState =
    await getTodayShiftState();

  if (shiftState.isClosed) {
    throw new Error(
      '今日班表已設定店休，不需要另外暫停 LINE 接單。'
    );
  }

  const nowMs =
    Date.now();

  let resumeAtMs = 0;
  let pauseReason = '';
  let pauseMode = '';

  if (mode === '30') {
    resumeAtMs =
      nowMs + 30 * 60 * 1000;
    pauseReason =
      '訂單量較大，暫停30分鐘';
    pauseMode =
      '30_minutes';
  } else if (mode === '60') {
    resumeAtMs =
      nowMs + 60 * 60 * 1000;
    pauseReason =
      '訂單量較大，暫停1小時';
    pauseMode =
      '60_minutes';
  } else if (
    mode === 'today'
  ) {
    resumeAtMs =
      getTaipeiNextMidnightMs();
    pauseReason =
      '今日停止接單';
    pauseMode =
      'today';
  } else {
    throw new Error(
      '不支援的暫停模式。'
    );
  }

  await storeOrderSettingsRef()
    .set(
      {
        acceptingOrders: false,
        pauseMode,
        pauseReason,
        pausedByUid:
          staff.uid,
        pausedByName:
          staff.name,
        pausedByRole:
          staff.role || '',
        pausedByLineUserId:
          staff.lineUserId,
        pausedAt:
          FieldValue.serverTimestamp(),
        pausedAtMs:
          nowMs,
        resumeAtMs,
        pauseDateKey:
          getTaipeiDateString(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

  return {
    acceptingOrders: false,
    source: 'manual_pause',
    reason: pauseReason,
    pauseMode,
    pausedByName:
      staff.name,
    resumeAtMs,
  };
}

async function resumeStoreOrders(
  staff
) {
  const shiftState =
    await getTodayShiftState();

  if (shiftState.isClosed) {
    throw new Error(
      '今日班表設定為店休。請先由管理員在班表解除店休後，才能恢復 LINE 接單。'
    );
  }

  await storeOrderSettingsRef()
    .set(
      {
        acceptingOrders: true,
        pauseMode: '',
        pauseReason: '',
        resumeAtMs: 0,
        resumedByUid:
          staff.uid,
        resumedByName:
          staff.name,
        resumedByRole:
          staff.role || '',
        resumedByLineUserId:
          staff.lineUserId,
        resumedAt:
          FieldValue.serverTimestamp(),
        resumedAtMs:
          Date.now(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

  return {
    acceptingOrders: true,
    source: 'manual_open',
  };
}

function buildStaffOrderSummary(orderDoc) {
  const lines = [
    '🔔 【新 LINE 訂單】',
    ''
  ];

  const subOrders =
    Array.isArray(orderDoc.subOrders)
      ? orderDoc.subOrders
      : [];

  for (const subOrder of subOrders) {
    lines.push(
      `【${
        subOrder.displayOrderNo ||
        subOrder.subOrderNo ||
        '新訂單'
      }】`
    );

    for (
      const [itemIndex, item] of (subOrder.items || []).entries()
    ) {
      lines.push(
        `${itemIndex + 1}. ${item.name} ${item.size || ''} ×${item.qty}`
      );

      const specs = [];

      if (item.sugar) {
        specs.push(item.sugar);
      }

      if (
        item.temp &&
        item.temp !== '冷'
      ) {
        specs.push(item.temp);
      } else if (item.ice) {
        specs.push(item.ice);
      }

      if (specs.length) {
        lines.push(
          `　${specs.join(' / ')}`
        );
      }

      for (
        const topping of item.toppings || []
      ) {
        lines.push(
          `　＋${topping.name}${
            Number(topping.qty || 0) > 1
              ? ` ×${topping.qty}`
              : ''
          }`
        );
      }

      for (
        const request of item.specialRequests || []
      ) {
        const requestSubtotal =
          Number(request.unitPrice || 0) *
          Number(request.qty || 0);

        lines.push(
          `　＋奶蓋 1份（${request.label}）` +
          (
            requestSubtotal > 0
              ? `　+$${requestSubtotal}`
              : ''
          )
        );
      }
    }

    if (
      subOrder.fulfillment === '外送'
    ) {
      lines.push(
        `📍 外送${
          subOrder.address
            ? `｜${subOrder.address}`
            : ''
        }`
      );

      if (subOrder.deliveryNote) {
        lines.push(
          `📝 ${subOrder.deliveryNote}`
        );
      }

      if (
        subOrder.contactName ||
        subOrder.phone
      ) {
        lines.push(
          `☎️ ${[
            subOrder.contactName,
            subOrder.phone
          ].filter(Boolean).join(' ')}`
        );
      }
    } else {
      lines.push('📍 自取');
    }

    lines.push(
      `⏱ ${subOrder.time || '未指定'}`
    );

    lines.push(
      `💰 本單 $${Number(subOrder.finalTotal || 0)}`
    );

    lines.push('');
  }

  const bagQty =
    Number(orderDoc.bags?.qty || 0);

  if (bagQty > 0) {
    lines.push(
      `🛍️ 塑膠袋 ×${bagQty}`
    );
  }

  lines.push(
    `💰 全部應收：$${Number(orderDoc.finalTotal || 0)}`
  );

  lines.push(
    '📌 狀態：待確認'
  );

  return lines
    .join('\n')
    .slice(0, 4200);
}

function buildStaffOrderMessage(orderDoc) {
  return {
    type: 'text',
    text: buildStaffOrderSummary(orderDoc),
    quickReply: {
      items: [
        {
          type: 'action',
          action: {
            type: 'postback',
            label: '✅ 接受訂單',
            data:
              `staff_accept|${orderDoc.orderId}`,
            displayText:
              `接受訂單 ${
                orderDoc.displayOrderNo || ''
              }`.trim()
          }
        }
      ]
    }
  };
}

async function notifyStaffForOrder(orderId) {
  const db = getFirestoreDb();

  const orderRef =
    db.collection('orders')
      .doc(orderId);

  const orderSnap =
    await orderRef.get();

  if (!orderSnap.exists) {
    throw new Error(
      `找不到正式訂單 ${orderId}`
    );
  }

  const orderDoc = {
    id: orderSnap.id,
    ...orderSnap.data(),
  };

  const staff =
    await getActiveStaffWithLineIds();

  const targetLineIds =
    staff
      .map(member => member.lineUserId)
      .filter(Boolean);

  if (targetLineIds.length === 0) {
    await orderRef.set(
      {
        staffNotificationStatus:
          'no_recipients',
        staffNotificationAudience:
          'today_working_staff',
        staffNotificationWorkDate:
          getTaipeiDateString(),
        staffNotificationTargetCount: 0,
        staffNotificationUpdatedAt:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      sent: false,
      reason: 'no_recipients',
      targetCount: 0,
    };
  }

  try {
    await sendLinePush(
      targetLineIds,
      [
        buildStaffOrderMessage(
          orderDoc
        )
      ]
    );

    await orderRef.set(
      {
        staffNotificationStatus: 'sent',
        staffNotificationAudience:
          'today_working_staff',
        staffNotificationWorkDate:
          getTaipeiDateString(),
        staffNotificationTargetCount:
          targetLineIds.length,
        staffNotificationLineUserIds:
          targetLineIds,
        staffNotifiedAt:
          FieldValue.serverTimestamp(),
        staffNotificationUpdatedAt:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return {
      sent: true,
      targetCount:
        targetLineIds.length,
    };
  } catch (error) {
    await orderRef.set(
      {
        staffNotificationStatus: 'failed',
        staffNotificationError:
          String(
            error?.message ||
            'unknown error'
          ).slice(0, 500),
        staffNotificationUpdatedAt:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    throw error;
  }
}

async function acceptFormalOrder(
  orderId,
  staffLineUserId
) {
  const staff =
    await findActiveStaffByLineUserId(
      staffLineUserId
    );

  if (!staff) {
    throw new Error(
      '此 LINE 帳號不是目前班表系統中的在職員工，無法接單。'
    );
  }

  const db = getFirestoreDb();

  const orderRef =
    db.collection('orders')
      .doc(orderId);

  const result =
    await db.runTransaction(
      async transaction => {
        const snap =
          await transaction.get(
            orderRef
          );

        if (!snap.exists) {
          throw new Error(
            '找不到這筆正式訂單。'
          );
        }

        const orderDoc = {
          id: snap.id,
          ...snap.data(),
        };

        if (
          orderDoc.status === '已接受'
        ) {
          return {
            duplicated: true,
            orderDoc,
            acceptedByName:
              orderDoc.acceptedByName ||
              '店員',
          };
        }

        if (
          orderDoc.status !== '待確認'
        ) {
          throw new Error(
            `目前訂單狀態為「${orderDoc.status || '未知'}」，不能執行接受。`
          );
        }

        const nextSubOrders =
          (orderDoc.subOrders || [])
            .map(subOrder => ({
              ...subOrder,
              status: '已接受',
            }));

        const nextHistory = [
          ...(Array.isArray(orderDoc.statusHistory)
            ? orderDoc.statusHistory
            : []),
          {
            fromStatus:
              orderDoc.status || '待確認',
            toStatus: '已接受',
            changedByUid:
              staff.uid,
            changedByName:
              staff.name,
            changedByRole:
              staff.role || '',
            source: 'LINE',
            changedAtMs:
              Date.now(),
          }
        ];

        const acceptedBy = {
          uid: staff.uid,
          name: staff.name,
          role: staff.role || '',
          isAdmin:
            staff.isAdmin === true,
          isManager:
            staff.isManager === true,
          lineUserId:
            staff.lineUserId,
          source: 'LINE',
          workDate:
            staff.workDate || '',
        };

        transaction.set(
          orderRef,
          {
            status: '已接受',
            subOrders: nextSubOrders,

            // 舊欄位保留，避免後續舊程式讀不到。
            acceptedByUid:
              staff.uid,
            acceptedByName:
              staff.name,
            acceptedByLineUserId:
              staff.lineUserId,
            acceptedAt:
              FieldValue.serverTimestamp(),

            acceptedBy,

            statusHistory:
              nextHistory,

            customerNotificationStatus:
              'pending',

            updatedAt:
              FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return {
          duplicated: false,
          orderDoc: {
            ...orderDoc,
            status: '已接受',
            subOrders: nextSubOrders,
            acceptedBy,
            acceptedByUid: staff.uid,
            acceptedByName: staff.name,
            acceptedByLineUserId:
              staff.lineUserId,
            statusHistory:
              nextHistory,
          },
          acceptedByName:
            staff.name,
        };
      }
    );

  return {
    ...result,
    staff,
  };
}

function buildCustomerAcceptedMessage(
  orderDoc,
  acceptedByName
) {
  const displayNos =
    Array.isArray(
      orderDoc.displayOrderNos
    )
      ? orderDoc.displayOrderNos
      : [];

  const numberText =
    displayNos.length > 0
      ? displayNos.join('、')
      : (
          orderDoc.displayOrderNo ||
          orderDoc.orderId ||
          ''
        );

  return [
    '✅ 店家已接受您的訂單！',
    '',
    `🧾 訂單編號：${numberText}`,
    `💰 應收：$${Number(orderDoc.finalTotal || 0)}`,
    '📌 狀態：已接受',
    '',
    '店家已收到訂單，將依訂單內容準備。'
  ].join('\n');
}

async function notifyCustomerOrderAccepted(
  orderId,
  orderDoc,
  acceptedByName
) {
  const customerLineUserId =
    String(
      orderDoc.lineUserId || ''
    ).trim();

  const orderRef =
    getFirestoreDb()
      .collection('orders')
      .doc(orderId);

  if (!customerLineUserId) {
    await orderRef.set(
      {
        customerNotificationStatus:
          'no_customer_line_id',
        customerNotificationUpdatedAt:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return false;
  }

  try {
    await sendLinePush(
      [customerLineUserId],
      [{
        type: 'text',
        text:
          buildCustomerAcceptedMessage(
            orderDoc,
            acceptedByName
          ),
      }]
    );

    await orderRef.set(
      {
        customerNotificationStatus:
          'sent',
        customerAcceptedNotifiedAt:
          FieldValue.serverTimestamp(),
        customerNotificationUpdatedAt:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return true;
  } catch (error) {
    await orderRef.set(
      {
        customerNotificationStatus:
          'failed',
        customerNotificationError:
          String(
            error?.message ||
            'unknown error'
          ).slice(0, 500),
        customerNotificationUpdatedAt:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    throw error;
  }
}

function makeStaffNextActionMessage(
  text,
  orderId,
  action,
  label,
  displayText
) {
  return {
    type: 'text',
    text,
    quickReply: {
      items: [
        {
          type: 'action',
          action: {
            type: 'postback',
            label,
            data: `${action}|${orderId}`,
            displayText,
          }
        }
      ]
    }
  };
}

function getOrderDisplayNo(orderDoc) {
  const displayNos =
    Array.isArray(orderDoc.displayOrderNos)
      ? orderDoc.displayOrderNos.filter(Boolean)
      : [];

  if (displayNos.length > 0) {
    return displayNos.join('、');
  }

  return (
    orderDoc.displayOrderNo ||
    orderDoc.orderId ||
    ''
  );
}

async function transitionFormalOrderStatus(
  orderId,
  staffLineUserId,
  expectedStatus,
  nextStatus
) {
  const staff =
    await findActiveStaffByLineUserId(
      staffLineUserId
    );

  if (!staff) {
    throw new Error(
      '此 LINE 帳號不是今天上班且可操作訂單的員工。'
    );
  }

  const db = getFirestoreDb();

  const orderRef =
    db.collection('orders')
      .doc(orderId);

  return db.runTransaction(
    async transaction => {
      const snap =
        await transaction.get(orderRef);

      if (!snap.exists) {
        throw new Error(
          '找不到這筆正式訂單。'
        );
      }

      const orderDoc = {
        id: snap.id,
        ...snap.data(),
      };

      if (
        orderDoc.status === nextStatus
      ) {
        return {
          duplicated: true,
          orderDoc,
          staff,
        };
      }

      if (
        orderDoc.status !== expectedStatus
      ) {
        throw new Error(
          `目前訂單狀態為「${orderDoc.status || '未知'}」，不能從「${expectedStatus}」切換成「${nextStatus}」。`
        );
      }

      const nextSubOrders =
        (orderDoc.subOrders || [])
          .map(subOrder => ({
            ...subOrder,
            status: nextStatus,
          }));

      const nextHistory = [
        ...(Array.isArray(orderDoc.statusHistory)
          ? orderDoc.statusHistory
          : []),
        {
          fromStatus:
            expectedStatus,
          toStatus:
            nextStatus,
          changedByUid:
            staff.uid,
          changedByName:
            staff.name,
          changedByRole:
            staff.role || '',
          source: 'LINE',
          changedAtMs:
            Date.now(),
        }
      ];

      const updateData = {
        status:
          nextStatus,
        subOrders:
          nextSubOrders,
        statusHistory:
          nextHistory,
        updatedAt:
          FieldValue.serverTimestamp(),
      };

      if (
        nextStatus === '製作中'
      ) {
        updateData.preparingBy = {
          uid: staff.uid,
          name: staff.name,
          role: staff.role || '',
          lineUserId:
            staff.lineUserId,
          source: 'LINE',
          workDate:
            staff.workDate || '',
        };
        updateData.preparingAt =
          FieldValue.serverTimestamp();
        updateData.preparingByUid =
          staff.uid;
        updateData.preparingByName =
          staff.name;
      }

      if (
        nextStatus === '已完成'
      ) {
        updateData.completedBy = {
          uid: staff.uid,
          name: staff.name,
          role: staff.role || '',
          lineUserId:
            staff.lineUserId,
          source: 'LINE',
          workDate:
            staff.workDate || '',
        };
        updateData.completedAt =
          FieldValue.serverTimestamp();
        updateData.completedByUid =
          staff.uid;
        updateData.completedByName =
          staff.name;
      }

      transaction.set(
        orderRef,
        updateData,
        { merge: true }
      );

      return {
        duplicated: false,
        orderDoc: {
          ...orderDoc,
          ...updateData,
          subOrders:
            nextSubOrders,
          statusHistory:
            nextHistory,
        },
        staff,
      };
    }
  );
}

function buildCustomerPreparingMessage(
  orderDoc
) {
  return [
    '🧋 您的訂單開始製作了！',
    '',
    `🧾 訂單編號：${getOrderDisplayNo(orderDoc)}`,
    `💰 應收：$${Number(orderDoc.finalTotal || 0)}`,
    '📌 狀態：製作中',
    '',
    '店家正在準備您的飲品。'
  ].join('\n');
}

function buildCustomerCompletedMessage(
  orderDoc
) {
  const subOrders =
    Array.isArray(orderDoc.subOrders)
      ? orderDoc.subOrders
      : [];

  const hasDelivery =
    subOrders.some(
      subOrder =>
        subOrder.fulfillment === '外送'
    );

  const hasPickup =
    subOrders.some(
      subOrder =>
        subOrder.fulfillment === '自取'
    );

  let finalLine =
    '您的訂單已完成。';

  if (
    hasPickup &&
    !hasDelivery
  ) {
    finalLine =
      '您的飲品已完成，可以前往取餐。';
  } else if (
    hasDelivery &&
    !hasPickup
  ) {
    finalLine =
      '您的飲品已完成，準備配送。';
  } else if (
    hasPickup &&
    hasDelivery
  ) {
    finalLine =
      '您的訂單已完成；自取品項可前往取餐，外送品項準備配送。';
  }

  return [
    '🎉 訂單已完成！',
    '',
    `🧾 訂單編號：${getOrderDisplayNo(orderDoc)}`,
    `💰 應收：$${Number(orderDoc.finalTotal || 0)}`,
    '📌 狀態：已完成',
    '',
    finalLine
  ].join('\n');
}

async function pushCustomerStatusMessage(
  orderId,
  orderDoc,
  messageText,
  statusKey
) {
  const customerLineUserId =
    String(
      orderDoc.lineUserId || ''
    ).trim();

  const orderRef =
    getFirestoreDb()
      .collection('orders')
      .doc(orderId);

  if (!customerLineUserId) {
    await orderRef.set(
      {
        [`${statusKey}CustomerNotificationStatus`]:
          'no_customer_line_id',
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return false;
  }

  try {
    await sendLinePush(
      [customerLineUserId],
      [{
        type: 'text',
        text: messageText,
      }]
    );

    await orderRef.set(
      {
        [`${statusKey}CustomerNotificationStatus`]:
          'sent',
        [`${statusKey}CustomerNotifiedAt`]:
          FieldValue.serverTimestamp(),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return true;
  } catch (error) {
    await orderRef.set(
      {
        [`${statusKey}CustomerNotificationStatus`]:
          'failed',
        [`${statusKey}CustomerNotificationError`]:
          String(
            error?.message ||
            'unknown error'
          ).slice(0, 500),
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    throw error;
  }
}


async function replyPromoChoice(
  replyToken,
  text,
  draftId,
  promotion
) {
  const reminderDrafts =
    (promotion?.perDraft || [])
      .filter(p => p.shouldRemindAddOne);

  const items = [];

  if (reminderDrafts.length === 0) {
    items.push({
      type: 'action',
      action: {
        type: 'postback',
        label: '直接結帳',
        data: `promo_checkout|${draftId}`,
        displayText: '直接結帳'
      }
    });
  } else {
    for (const promo of reminderDrafts.slice(0, 8)) {
      const label =
        reminderDrafts.length === 1
          ? '➕ 再加一杯'
          : `➕ 訂單${promo.draftIndex + 1}加1杯`;

      items.push({
        type: 'action',
        action: {
          type: 'postback',
          label,
          data:
            `promo_add|${draftId}|${promo.draftIndex}`,
          displayText:
            reminderDrafts.length === 1
              ? '再加一杯'
              : `訂單${promo.draftIndex + 1}再加一杯`
        }
      });
    }

    items.push({
      type: 'action',
      action: {
        type: 'postback',
        label: '直接結帳',
        data: `promo_checkout|${draftId}`,
        displayText: '直接結帳'
      }
    });
  }

  items.push({
    type: 'action',
    action: {
      type: 'postback',
      label: '❌ 取消',
      data: `canceldraft|${draftId}`,
      displayText: '取消訂單'
    }
  });

  return replyLineMessages(
    replyToken,
    [{
      type: 'text',
      text,
      quickReply: { items }
    }]
  );
}

function customerPreferenceRef(lineUserId) {
  return getFirestoreDb()
    .collection('customerPreferences')
    .doc(lineUserId);
}

async function getCustomerBagPreference(lineUserId) {
  if (!lineUserId) return null;

  const snap =
    await customerPreferenceRef(
      lineUserId
    ).get();

  if (!snap.exists) return null;

  return snap.data() || null;
}

async function setCustomerNoBagPreference(
  lineUserId,
  enabled
) {
  if (!lineUserId) {
    throw new Error(
      '缺少 LINE User ID，無法儲存常客偏好。'
    );
  }

  const ref =
    customerPreferenceRef(
      lineUserId
    );

  if (enabled) {
    await ref.set(
      {
        lineUserId,
        bagPreference: 'no_bag',
        skipBagQuestion: true,
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  } else {
    await ref.set(
      {
        lineUserId,
        bagPreference:
          FieldValue.delete(),
        skipBagQuestion: false,
        updatedAt:
          FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }
}

function makeBagQuestionMessage(draftId) {
  const items =
    [0, 1, 2, 3].map(qty => ({
      type: 'action',
      action: {
        type: 'postback',
        label:
          qty === 0
            ? '不用'
            : `${qty}個`,
        data:
          `bag|${draftId}|${qty}`,
        displayText:
          qty === 0
            ? '不用塑膠袋'
            : `塑膠袋${qty}個`
      }
    }));

  items.push({
    type: 'action',
    action: {
      type: 'postback',
      label: '以後都不用',
      data:
        `bagpref_no|${draftId}`,
      displayText:
        '以後都不用塑膠袋'
    }
  });

  return {
    type: 'text',
    text:
      '🛍️ 需要加購塑膠袋嗎？\n塑膠袋 $1／個\n\n常客可選「以後都不用」，之後會自動略過此步驟。',
    quickReply: {
      items
    }
  };
}

async function proceedToBagStage(
  replyToken,
  draftId,
  leadingText = ''
) {
  const draftDoc =
    await getDraftDocument(
      draftId
    );

  if (!draftDoc) {
    await replyLineMessage(
      replyToken,
      '⚠️ 找不到這份草稿，請重新輸入訂單。'
    );
    return;
  }

  const lineUserId =
    String(
      draftDoc.lineUserId || ''
    ).trim();

  const preference =
    await getCustomerBagPreference(
      lineUserId
    );

  if (
    preference?.bagPreference ===
      'no_bag' &&
    preference?.skipBagQuestion ===
      true
  ) {
    const runtimeDrafts =
      normalizeStoredDrafts(
        draftDoc.drafts || []
      );

    await updateDraftDocument(
      draftId,
      runtimeDrafts,
      {
        bagQty: 0,
        fields: {
          status:
            'waiting_confirm',
          bagPreferenceApplied:
            'no_bag',
        },
      }
    );

    const updated =
      await getDraftDocument(
        draftId
      );

    const messages = [];

    if (leadingText) {
      messages.push({
        type: 'text',
        text: leadingText
      });
    }

    messages.push(
      makeFinalConfirmationMessage(
        draftId,
        updated
      )
    );

    await replyLineMessages(
      replyToken,
      messages
    );
    return;
  }

  const messages = [];

  if (leadingText) {
    messages.push({
      type: 'text',
      text: leadingText
    });
  }

  messages.push(
    makeBagQuestionMessage(
      draftId
    )
  );

  await replyLineMessages(
    replyToken,
    messages
  );
}

async function replyBagQuestion(
  replyToken,
  draftId
) {
  return proceedToBagStage(
    replyToken,
    draftId
  );
}

function buildFinalDraftText(draftDoc) {
  const drafts =
    normalizeStoredDrafts(
      draftDoc.drafts || []
    );

  const output = [
    '🧋 最終訂單確認',
    ''
  ];

  drafts.forEach((draft, draftIndex) => {
    const isMulti = drafts.length > 1;

    if (isMulti) {
      output.push(`【訂單 ${draftIndex + 1}】`);
    }

    let draftOriginalTotal = 0;

    for (const [itemIndex, item] of (draft.items || []).entries()) {
      const unitFinalPrice =
        Number(item.unitFinalPrice || 0);

      const subtotal =
        unitFinalPrice *
        Number(item.qty || 0);

      draftOriginalTotal += subtotal;

      output.push(
        `${itemIndex + 1}. ${item.name} ${item.size} ×${item.qty}　$${subtotal}`
      );

      const specs = [];

      if (item.sugar) {
        specs.push(item.sugar);
      }

      if (
        item.temp &&
        item.temp !== '冷'
      ) {
        specs.push(item.temp);
      } else if (item.ice) {
        specs.push(item.ice);
      }

      if (specs.length) {
        output.push(
          `　${specs.join(' / ')}`
        );
      }

      for (
        const topping of item.toppings || []
      ) {
        const toppingSubtotal =
          Number(topping.unitPrice || 0) *
          Number(topping.qty || 0);

        output.push(
          `　＋${topping.name}` +
          `${
            Number(topping.qty || 0) > 1
              ? ` ×${topping.qty}`
              : ''
          }` +
          `　+$${toppingSubtotal}`
        );
      }

      for (
        const request of item.specialRequests || []
      ) {
        output.push(
          `　📝 特殊需求：${request.label}` +
          (
            request.pricingStatus === 'unconfigured'
              ? '（加價未設定）'
              : ''
          )
        );
      }
    }

    output.push(
      draft.fulfillment === '外送'
        ? `📍 外送${
            draft.address
              ? `｜${draft.address}`
              : ''
          }`
        : '📍 自取'
    );

    if (
      draft.fulfillment === '外送' &&
      draft.deliveryNote
    ) {
      output.push(
        `📝 外送備註：${draft.deliveryNote}`
      );
    }

    if (
      draft.fulfillment === '外送' &&
      (draft.contactName || draft.phone)
    ) {
      output.push(
        `☎️ 聯絡：${[
          draft.contactName,
          draft.phone
        ].filter(Boolean).join(' ')}`
      );
    }

    output.push(
      `⏱ ${draft.time || '未指定'}`
    );

    const promo =
      calculatePromotionForItems(
        draft.items || []
      );

    output.push(
      `🥤 本單 ${promo.drinkCount} 杯`
    );

    output.push(
      `原價：$${draftOriginalTotal}`
    );

    if (promo.freeDrinkCount > 0) {
      output.push(
        `🎁 買10送1 ×${promo.freeDrinkCount}：-$${promo.discountAmount}`
      );
    }

    output.push(
      `本單優惠後：$${
        draftOriginalTotal -
        promo.discountAmount
      }`
    );

    if (draftIndex < drafts.length - 1) {
      output.push('');
    }
  });

  output.push('');

  const bagQty =
    Number(draftDoc.bags?.qty || 0);

  if (
    draftDoc.bagPreferenceApplied ===
    'no_bag'
  ) {
    output.push(
      '♻️ 已套用常客偏好：不用塑膠袋'
    );
  }

  if (bagQty > 0) {
    output.push(
      `🛍️ 塑膠袋 ×${bagQty}：+$${bagQty}`
    );
  }

  output.push('----------------');
  output.push(
    `💰 全部應收：$${Number(draftDoc.finalTotal || 0)}`
  );

  output.push('');
  output.push(
    '✅ 按下「確認訂單」後，將建立正式 orders 訂單。'
  );
  output.push(
    '✅ 確認後會通知今日上班人員接單；接受、製作中、完成時都會更新訂單狀態。'
  );

  output.push('');
  output.push(
    '※ 實際金額依發票開立金額為主。'
  );

  return output
    .join('\n')
    .slice(0, 4800);
}

function makeFinalConfirmationMessage(
  draftId,
  draftDoc
) {
  return {
    type: 'text',
    text: buildFinalDraftText(draftDoc),
    quickReply: {
      items: [
        {
          type: 'action',
          action: {
            type: 'postback',
            label: '✅ 確認訂單',
            data: `confirmdraft|${draftId}`,
            displayText: '確認訂單'
          }
        },
        {
          type: 'action',
          action: {
            type: 'postback',
            label: '✏️ 修改訂單',
            data: `modifydraft|${draftId}`,
            displayText: '修改訂單'
          }
        },
        {
          type: 'action',
          action: {
            type: 'postback',
            label: '❌ 取消',
            data: `canceldraft|${draftId}`,
            displayText: '取消訂單'
          }
        }
      ]
    }
  };
}

async function replyFinalConfirmation(replyToken, draftId) {
  const draftDoc = await getDraftDocument(draftId);

  if (!draftDoc) {
    return replyLineMessage(
      replyToken,
      '⚠️ 找不到這份訂單草稿，請重新輸入訂單。'
    );
  }

  return replyLineMessages(
    replyToken,
    [
      makeFinalConfirmationMessage(
        draftId,
        draftDoc
      )
    ]
  );
}

// LINE OA 既有自動回覆關鍵字。
// 這些文字交給 LINE Official Account Manager 原本的自動回覆處理，
// 避免 Webhook 再多回一則。

const FEEDBACK_INTENT_PATTERNS = [
  /反映/,
  /反饋/,
  /客訴/,
  /建議/,
  /抱怨/,
  /服務態度/,
  /服務不好/,
  /態度不好/,
  /不好喝/,
  /太甜/,
  /太淡/,
  /太苦/,
  /有異物/,
  /異物/,
  /喝到/,
  /做錯/,
  /做成/,
  /送錯/,
  /漏做/,
  /漏給/,
  /少給/,
  /沒給/,
  /少了/,
  /品質問題/,
  /想詢問/,
  /請問/,
];

function getOrderIntentSignals(message) {
  const text = String(message || '').trim();

  const productHits =
    findProductHits(
      normalizePunctuation(
        normalizeFulfillment(text)
      )
    );

  const hasProduct =
    productHits.length > 0;

  const hasQty =
    /(?:\d+|[一二兩三四五六七八九十]+)\s*(?:杯|瓶)|[xX×*]\s*\d+|\d+\s*[xX×*]/.test(text);

  const hasSugarIce =
    /(正常糖|少糖|半糖|微糖|一分糖|無糖|正常冰|少冰|微冰|去冰|常溫|熱)/.test(text);

  const hasFulfillment =
    /(自取|外送|幫我送|送到|我過去拿|我去拿|過去拿|到店取|取餐)/.test(text);

  const hasAddress =
    /(?:地址\s*[:：]|(?:路|街|巷|弄)\s*\d+.*號)/.test(text);

  const hasOrderVerb =
    /(我要|要一杯|要兩杯|來一杯|來兩杯|幫我做|幫我準備|麻煩外送|麻煩送|點餐|訂飲料|訂餐)/.test(text);

  const hasMultipleProductLines =
    text
      .split(/\r?\n/)
      .filter(line =>
        findProductHits(
          normalizePunctuation(
            normalizeFulfillment(line)
          )
        ).length > 0
      )
      .length >= 2;

  const hasFeedbackSignal =
    FEEDBACK_INTENT_PATTERNS.some(
      pattern => pattern.test(text)
    );

  return {
    hasProduct,
    hasQty,
    hasSugarIce,
    hasFulfillment,
    hasAddress,
    hasOrderVerb,
    hasMultipleProductLines,
    hasFeedbackSignal,
  };
}

function isLikelyOrderMessage(message) {
  const signals =
    getOrderIntentSignals(message);

  if (!signals.hasProduct) {
    return false;
  }

  // 明確訂單：商品 + 杯數，是最可靠的訊號。
  if (signals.hasQty) {
    return true;
  }

  // 常見簡短點餐：「綠茶無糖去冰」、「綠茶我過去拿」。
  if (
    signals.hasSugarIce ||
    signals.hasFulfillment ||
    signals.hasAddress ||
    signals.hasOrderVerb ||
    signals.hasMultipleProductLines
  ) {
    // 若同時是客訴語句，至少需要兩個點餐訊號才啟動，
    // 避免「綠茶太甜了」之類的反饋被誤判。
    if (signals.hasFeedbackSignal) {
      const strongSignalCount = [
        signals.hasQty,
        signals.hasSugarIce,
        signals.hasFulfillment,
        signals.hasAddress,
        signals.hasOrderVerb,
        signals.hasMultipleProductLines,
      ].filter(Boolean).length;

      return strongSignalCount >= 2;
    }

    return true;
  }

  return false;
}

const PASSTHROUGH_KEYWORDS = new Set(['評論']);

// 商品資料：由 TEA TOP V1.7 規則版商品主檔內嵌。
const PRODUCTS = [{"id":"P001","category":"找好茶","name":"招牌高山青","sizes":{"M":30.0,"L":35.0,"瓶":55.0},"defaultSize":"L","aliases":["高山青","青茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P002","category":"找好茶","name":"青茶3Q","sizes":{"L":55.0},"defaultSize":"L","aliases":["青茶3Q","3Q青茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P003","category":"找好茶","name":"烏龍綠茶","sizes":{"M":25.0,"L":30.0,"瓶":50.0},"defaultSize":"L","aliases":["烏龍綠","烏綠"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P004","category":"找好茶","name":"茉香綠茶","sizes":{"M":30.0,"L":35.0,"瓶":55.0},"defaultSize":"L","aliases":["綠茶","茉綠","無糖綠"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P005","category":"找好茶","name":"大吉嶺紅茶","sizes":{"M":30.0,"L":35.0,"瓶":55.0},"defaultSize":"L","aliases":["紅茶","大吉嶺"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P006","category":"找好茶","name":"日月潭紅茶","sizes":{"M":30.0,"L":35.0,"瓶":55.0},"defaultSize":"L","aliases":["日月紅","日月潭"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P007","category":"找好茶","name":"冷泡冬片","sizes":{"M":30.0,"L":35.0,"瓶":55.0},"defaultSize":"L","aliases":["冬片","冷泡冬片","冷泡"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P008","category":"找好茶","name":"奶香金萱","sizes":{"L":40.0,"瓶":60.0},"defaultSize":"L","aliases":["奶金","金萱"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P009","category":"找好茶","name":"108茶王","sizes":{"L":45.0,"瓶":65.0},"defaultSize":"L","aliases":["108","茶王"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P010","category":"找好茶","name":"白毫烏龍","sizes":{"M":60.0,"L":65.0},"defaultSize":"L","aliases":["白毫","白毫烏龍"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P011","category":"找好茶","name":"珍珠紅/綠/青","sizes":{"L":45.0},"defaultSize":"L","aliases":["珍珠紅","珍珠綠","珍珠青"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P012","category":"找好茶","name":"焙香粉角金萱","sizes":{"L":50.0},"defaultSize":"L","aliases":["粉角金萱","焙香粉角金萱"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P013","category":"芝士奶蓋","name":"奶蓋綠/青/烏/金","sizes":{"L":60.0},"defaultSize":"L","aliases":["奶蓋綠","奶蓋青","奶蓋烏","奶蓋金"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P014","category":"芝士奶蓋","name":"奶蓋紅茶/日月紅","sizes":{"L":60.0},"defaultSize":"L","aliases":["奶蓋紅茶","奶蓋日月紅"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P015","category":"芝士奶蓋","name":"奶蓋蕎麥","sizes":{"L":60.0},"defaultSize":"L","aliases":["奶蓋蕎麥"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P016","category":"芝士奶蓋","name":"炳叔奶蓋金萱","sizes":{"M":65.0,"L":75.0},"defaultSize":"L","aliases":["炳叔奶蓋","奶蓋金萱"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P017","category":"找鮮奶","name":"紅茶鮮奶茶","sizes":{"L":65.0},"defaultSize":"L","aliases":["紅茶鮮奶","鮮奶紅茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P018","category":"找鮮奶","name":"珍珠鮮奶茶","sizes":{"L":65.0},"defaultSize":"L","aliases":["珍珠鮮奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P019","category":"找鮮奶","name":"108焙烏龍鮮奶茶","sizes":{"L":70.0},"defaultSize":"L","aliases":["108鮮奶","焙烏龍鮮奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P020","category":"找鮮奶","name":"蕎麥鮮奶茶","sizes":{"L":70.0},"defaultSize":"L","aliases":["蕎麥鮮奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P021","category":"找鮮奶","name":"雙Q鮮奶茶","sizes":{"L":75.0},"defaultSize":"L","aliases":["雙Q鮮奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P022","category":"找鮮奶","name":"黑糖珍珠鮮奶","sizes":{"L":80.0},"defaultSize":"L","aliases":["黑糖珍珠鮮奶"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P023","category":"找鮮奶","name":"紅豆粉粿鮮奶","sizes":{"M":65.0,"L":90.0},"defaultSize":"L","aliases":["紅豆粉粿鮮奶","紅豆粉粿"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P024","category":"找果茶","name":"甘蔗青","sizes":{"L":65.0,"瓶":85.0},"defaultSize":"L","aliases":["甘蔗青","蔗青"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P025","category":"找果茶","name":"芒果綠茶","sizes":{"L":50.0,"瓶":75.0},"defaultSize":"L","aliases":["芒果綠"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P026","category":"找果茶","name":"日月蘋安","sizes":{"L":55.0,"瓶":80.0},"defaultSize":"L","aliases":["蘋安","日月蘋安","日月平安"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P027","category":"找果茶","name":"檸檬綠茶","sizes":{"L":55.0},"defaultSize":"L","aliases":["檸檬綠"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"固定","fixedIce":"依標準配方","iceOptions":[],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P028","category":"找果茶","name":"百香綠","sizes":{"L":60.0},"defaultSize":"L","aliases":["百香綠茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P029","category":"找果茶","name":"甘檸冷泡","sizes":{"L":65.0,"瓶":85.0},"defaultSize":"L","aliases":["甘檸","甘蔗檸檬冷泡"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P030","category":"找果茶","name":"橙香白毫烏龍","sizes":{"L":69.0},"defaultSize":"L","aliases":["橙香白毫","白毫橙香"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P031","category":"找果茶","name":"柳橙綠","sizes":{"L":70.0},"defaultSize":"L","aliases":["柳橙綠茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P032","category":"找果茶","name":"百香QQ","sizes":{"L":70.0},"defaultSize":"L","aliases":["百香QQ","百香雙Q","百香雙q","百香Q Q","百香ＱＱ","百香雙Q茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P033","category":"找果茶","name":"芒果鳳梨果粒茶","sizes":{"L":70.0},"defaultSize":"L","aliases":["芒果鳳梨"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P034","category":"找果茶","name":"葡萄柚果粒茶","sizes":{"L":70.0},"defaultSize":"L","aliases":["葡萄柚果粒"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P035","category":"無咖啡因","name":"古早味冬瓜茶","sizes":{"L":35.0,"瓶":55.0},"defaultSize":"L","aliases":["冬瓜茶","古早味冬瓜"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P036","category":"無咖啡因","name":"蕎麥茶","sizes":{"L":40.0,"瓶":60.0},"defaultSize":"L","aliases":["蕎麥"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P037","category":"無咖啡因","name":"冬瓜仙草","sizes":{"L":45.0},"defaultSize":"L","aliases":["冬瓜仙草"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P038","category":"無咖啡因","name":"蘋果冰醋","sizes":{"L":45.0,"瓶":75.0},"defaultSize":"L","aliases":["蘋果醋","冰醋"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P039","category":"無咖啡因","name":"冬瓜檸檬","sizes":{"L":55.0,"瓶":75.0},"defaultSize":"L","aliases":["冬檸"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P040","category":"無咖啡因","name":"冬梅粉粿","sizes":{"L":60.0},"defaultSize":"L","aliases":["冬梅粉粿"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P041","category":"無咖啡因","name":"蕎麥粉粿","sizes":{"L":60.0},"defaultSize":"L","aliases":["蕎麥粉粿"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P042","category":"無咖啡因","name":"轟蜜蕎麥粉粿","sizes":{"L":60.0,"瓶":85.0},"defaultSize":"L","aliases":["轟蜜蕎麥","蜜蕎麥粉粿"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P043","category":"無咖啡因","name":"桂花凍蜜檸","sizes":{"L":65.0},"defaultSize":"L","aliases":["桂花凍蜜檸"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"固定","fixedIce":"依標準配方","iceOptions":[],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P044","category":"無咖啡因","name":"芒果冰沙","sizes":{"L":50.0},"defaultSize":"L","aliases":["芒果冰沙"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"冰沙固定","fixedIce":"冰沙","iceOptions":[],"temp":{"冷":true,"常溫":false,"溫":false,"熱":false},"slush":true,"note":""},{"id":"P045","category":"無咖啡因","name":"綠豆星沙","sizes":{"L":50.0},"defaultSize":"L","aliases":["綠豆沙","綠豆星沙"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"冰沙固定","fixedIce":"冰沙","iceOptions":[],"temp":{"冷":true,"常溫":false,"溫":false,"熱":false},"slush":true,"note":""},{"id":"P046","category":"無咖啡因","name":"綠豆星沙牛奶","sizes":{"L":60.0},"defaultSize":"L","aliases":["綠豆沙牛奶","綠豆星沙牛奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"冰沙固定","fixedIce":"冰沙","iceOptions":[],"temp":{"冷":true,"常溫":false,"溫":false,"熱":false},"slush":true,"note":""},{"id":"P047","category":"找特調","name":"冬瓜青茶","sizes":{"L":50.0,"瓶":70.0},"defaultSize":"L","aliases":["冬瓜青"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P048","category":"找特調","name":"青梅青/綠","sizes":{"L":55.0},"defaultSize":"L","aliases":["青梅青","青梅綠"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P049","category":"找特調","name":"多多綠茶","sizes":{"L":55.0,"瓶":75.0},"defaultSize":"L","aliases":["多多綠"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P050","category":"找特調","name":"8冰綠","sizes":{"L":50.0,"瓶":75.0},"defaultSize":"L","aliases":["八冰綠","8冰綠"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P051","category":"找特調","name":"仙楂108","sizes":{"L":50.0,"瓶":75.0},"defaultSize":"L","aliases":["仙楂108","山楂108"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P052","category":"找特調","name":"桂花凍108","sizes":{"L":60.0},"defaultSize":"L","aliases":["桂花108","桂花凍108"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"固定","fixedIce":"依標準配方","iceOptions":[],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P053","category":"找特調","name":"轟蜜茶","sizes":{"L":60.0,"瓶":85.0},"defaultSize":"L","aliases":["轟蜜茶","蜂蜜茶"],"active":true,"sugarMode":"限制調整","fixedSugar":"","minSugar":"微糖","sugarOptions":["正常糖","少糖","半糖","微糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P054","category":"找特調","name":"冬瓜檸檬粉角","sizes":{"L":65.0},"defaultSize":"L","aliases":["冬檸粉角","冬瓜檸檬粉角"],"active":true,"sugarMode":"固定","fixedSugar":"依標準配方","minSugar":"","sugarOptions":[],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P055","category":"找奶茶","name":"靚奶茶","sizes":{"L":55.0,"瓶":75.0},"defaultSize":"L","aliases":["靚奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P056","category":"找奶茶","name":"靚奶凍","sizes":{"L":65.0},"defaultSize":"L","aliases":["靚奶凍"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P057","category":"找奶茶","name":"奶茶/奶綠","sizes":{"L":55.0,"瓶":75.0},"defaultSize":"L","aliases":["奶茶","奶綠"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P058","category":"找奶茶","name":"烏龍奶茶","sizes":{"L":55.0,"瓶":75.0},"defaultSize":"L","aliases":["烏龍奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P059","category":"找奶茶","name":"108焙烏龍奶茶","sizes":{"L":60.0},"defaultSize":"L","aliases":["108奶茶","焙烏龍奶茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P060","category":"找奶茶","name":"珍珠奶茶","sizes":{"L":55.0},"defaultSize":"L","aliases":["珍奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P061","category":"找奶茶","name":"粉角奶茶","sizes":{"L":65.0},"defaultSize":"L","aliases":["粉角奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P062","category":"找奶茶","name":"仙草凍奶茶","sizes":{"L":65.0},"defaultSize":"L","aliases":["仙草奶茶","仙草凍奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P063","category":"找奶茶","name":"粉粿奶茶","sizes":{"L":65.0},"defaultSize":"L","aliases":["粉粿奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P064","category":"找奶茶","name":"當代雙Q","sizes":{"L":65.0,"瓶":85.0},"defaultSize":"L","aliases":["雙Q","當代雙Q"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P065","category":"找奶茶","name":"珍珠紅豆奶","sizes":{"L":65.0},"defaultSize":"L","aliases":["紅豆珍奶","珍珠紅豆奶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P066","category":"找奶茶","name":"紫芋西米露","sizes":{"L":70.0},"defaultSize":"L","aliases":["紫芋西米露","芋頭西米露"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":""},{"id":"P067","category":"找奶茶","name":"白毫烏龍輕乳茶","sizes":{"L":75.0},"defaultSize":"L","aliases":["白毫輕乳","烏龍輕乳"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":""},{"id":"P068","category":"找果茶","name":"西瓜綠","sizes":{"L":65.0},"defaultSize":"L","aliases":["西瓜綠","西瓜綠茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":"新增：使用者補充"},{"id":"P069","category":"找果茶","name":"西瓜烏龍","sizes":{"L":70.0},"defaultSize":"L","aliases":["西瓜烏龍"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":"新增：使用者補充"},{"id":"P070","category":"芝士奶蓋","name":"奶蓋西瓜綠","sizes":{"L":70.0},"defaultSize":"L","aliases":["奶蓋西瓜綠","西瓜奶蓋綠","西瓜奶蓋綠茶"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":true},"slush":false,"note":"新增：使用者補充"},{"id":"P071","category":"芝士奶蓋","name":"奶蓋西瓜烏龍","sizes":{"L":75.0},"defaultSize":"L","aliases":["奶蓋西瓜烏龍","西瓜奶蓋烏龍","西瓜奶蓋烏"],"active":true,"sugarMode":"自由調整","fixedSugar":"","minSugar":"","sugarOptions":["正常糖","少糖","半糖","微糖","一分糖","無糖"],"iceMode":"自由調整","fixedIce":"","iceOptions":["多冰","正常冰","少冰","微冰","去冰","完全去冰"],"temp":{"冷":true,"常溫":true,"溫":true,"熱":false},"slush":false,"note":"新增：使用者補充"}];

// ==========================================
// Webhook 主入口
// ==========================================
export const config = {
  api: {
    bodyParser: false,
  },
};

export default async function handler(req, res) {
  if (req.method === 'GET') {
    return res.status(200).send('OK');
  }

  if (req.method !== 'POST') {
    return res.status(405).send('Method Not Allowed');
  }

  try {
    const rawBody = await readRawBody(req);

    if (!rawBody) {
      return res.status(200).send('OK');
    }

    const signature = String(req.headers['x-line-signature'] || '');

    if (signature) {
      if (!CHANNEL_SECRET) {
        console.error('缺少 LINE_CHANNEL_SECRET');
        return res.status(500).send('Missing LINE_CHANNEL_SECRET');
      }

      const isValid = verifyLineSignature(rawBody, signature, CHANNEL_SECRET);

      if (!isValid) {
        console.warn('LINE Webhook signature 驗證失敗');
        return res.status(401).send('Invalid signature');
      }

      let body;

      try {
        body = JSON.parse(rawBody);
      } catch (error) {
        console.error('LINE Webhook JSON 解析失敗:', error);
        return res.status(400).send('Invalid JSON');
      }

      const { events } = body || {};

      if (!Array.isArray(events) || events.length === 0) {
        return res.status(200).send('OK');
      }

      for (const event of events) {
        const replyToken = event.replyToken;
        if (!replyToken) continue;

        if (event.type === 'postback') {
          const data = String(event.postback?.data || '');
          const lineUserId = event.source?.userId || '';

          if (data.startsWith('promo_add|')) {
            const parts = data.split('|');
            const draftId = parts[1] || '';
            const targetDraftIndex =
              Math.max(0, Number(parts[2] || 0));

            const draftDoc =
              await getDraftDocument(draftId);

            if (!draftDoc) {
              await replyLineMessage(
                replyToken,
                '⚠️ 找不到這份草稿，請重新輸入訂單。'
              );
              continue;
            }

            const targetDraft =
              (draftDoc.drafts || [])[targetDraftIndex];

            if (!targetDraft) {
              await replyLineMessage(
                replyToken,
                '⚠️ 找不到要加杯的那張訂單，請重新輸入訂單。'
              );
              continue;
            }

            await getFirestoreDb()
              .collection('orderDrafts')
              .doc(draftId)
              .set({
                status: 'waiting_add_one',
                updatedAt:
                  FieldValue.serverTimestamp(),
              }, { merge: true });

            await setLineSession(lineUserId, {
              mode: 'waiting_add_one',
              draftId,
              targetDraftIndex,
            });

            await replyLineMessage(
              replyToken,
              [
                `➕ 好的，請替「訂單 ${targetDraftIndex + 1}」再加 1 杯飲料。`,
                '',
                '例如：',
                '綠茶一分糖去冰',
                '奶茶加珍珠微糖微冰',
                '',
                '這一步只接受 1 杯，原本訂單資料會保留。'
              ].join('\n')
            );
            continue;
          }

          if (data.startsWith('promo_checkout|')) {
            const draftId =
              data.slice('promo_checkout|'.length);

            await getFirestoreDb()
              .collection('orderDrafts')
              .doc(draftId)
              .set({
                status: 'waiting_bag',
                updatedAt: FieldValue.serverTimestamp(),
              }, { merge: true });

            await clearLineSession(lineUserId);
            await replyBagQuestion(replyToken, draftId);
            continue;
          }

          if (data.startsWith('bagpref_no|')) {
            const draftId =
              data.slice(
                'bagpref_no|'.length
              );

            const draftDoc =
              await getDraftDocument(
                draftId
              );

            if (!draftDoc) {
              await replyLineMessage(
                replyToken,
                '⚠️ 找不到這份草稿，請重新輸入訂單。'
              );
              continue;
            }

            try {
              await setCustomerNoBagPreference(
                lineUserId,
                true
              );

              const runtimeDrafts =
                normalizeStoredDrafts(
                  draftDoc.drafts || []
                );

              await updateDraftDocument(
                draftId,
                runtimeDrafts,
                {
                  bagQty: 0,
                  fields: {
                    status:
                      'waiting_confirm',
                    bagPreferenceApplied:
                      'no_bag',
                  },
                }
              );

              await clearLineSession(
                lineUserId
              );

              await replyLineMessages(
                replyToken,
                [
                  {
                    type: 'text',
                    text:
                      '♻️ 已記住：之後這個 LINE 帳號預設都不需要塑膠袋。\n如要取消，可輸入「恢復詢問塑膠袋」。'
                  },
                  makeFinalConfirmationMessage(
                    draftId,
                    await getDraftDocument(
                      draftId
                    )
                  )
                ]
              );
            } catch (error) {
              console.error(
                '儲存塑膠袋偏好失敗',
                error
              );

              await replyLineMessage(
                replyToken,
                '⚠️ 常客偏好儲存失敗，請再試一次。'
              );
            }

            continue;
          }

          if (data.startsWith('bag|')) {
            const parts = data.split('|');
            const draftId = parts[1];
            const bagQty = Math.max(
              0,
              Math.min(99, Number(parts[2] || 0))
            );

            const draftDoc =
              await getDraftDocument(draftId);

            if (!draftDoc) {
              await replyLineMessage(
                replyToken,
                '⚠️ 找不到這份草稿，請重新輸入訂單。'
              );
              continue;
            }

            const runtimeDrafts =
              normalizeStoredDrafts(draftDoc.drafts || []);

            await updateDraftDocument(
              draftId,
              runtimeDrafts,
              {
                bagQty,
                fields: {
                  status: 'waiting_confirm',
                  bagPreferenceApplied:
                    FieldValue.delete(),
                },
              }
            );

            await clearLineSession(lineUserId);
            await replyFinalConfirmation(
              replyToken,
              draftId
            );
            continue;
          }

          if (data.startsWith('store_pause|')) {
            const mode =
              data.split('|')[1] || '';

            const currentState =
              await getOrderAcceptanceState();

            if (
              currentState.source ===
              'shift_closed'
            ) {
              await replyLineMessage(
                replyToken,
                buildCustomerClosedMessage(
                  currentState
                )
              );
              continue;
            }

            const staff =
              await findActiveStaffByLineUserId(
                lineUserId
              );

            if (!staff) {
              await replyLineMessage(
                replyToken,
                '⚠️ 只有今天上班且已綁定 LINE ID 的店員可以暫停接單。'
              );
              continue;
            }

            try {
              const state =
                await pauseStoreOrders(
                  staff,
                  mode
                );

              const replyText = [
                '🔴 LINE 接單已暫停',
                '',
                `操作人：${staff.name}`,
                `原因：${state.reason}`,
                state.resumeAtMs
                  ? `預計恢復：${formatTaipeiTime(state.resumeAtMs)}`
                  : ''
              ].filter(Boolean).join('\n');

              await replyLineMessage(
                replyToken,
                replyText
              );

              await notifyOtherWorkingStaff(
                lineUserId,
                replyText
              );
            } catch (error) {
              await replyLineMessage(
                replyToken,
                [
                  '⚠️ 無法暫停接單。',
                  `原因：${error.message || '未知錯誤'}`
                ].join('\n')
              );
            }

            continue;
          }

          if (data === 'store_resume') {
            const currentState =
              await getOrderAcceptanceState();

            if (
              currentState.source ===
              'shift_closed'
            ) {
              await replyLineMessage(
                replyToken,
                [
                  '⚠️ 今日班表設定為店休。',
                  '店員不能從 LINE 直接解除。',
                  '請先由管理員在班表解除店休。'
                ].join('\n')
              );
              continue;
            }

            const staff =
              await findActiveStaffByLineUserId(
                lineUserId
              );

            if (!staff) {
              await replyLineMessage(
                replyToken,
                '⚠️ 只有今天上班且已綁定 LINE ID 的店員可以恢復接單。'
              );
              continue;
            }

            try {
              await resumeStoreOrders(
                staff
              );

              const replyText = [
                '🟢 LINE 接單已恢復',
                '',
                `操作人：${staff.name}`,
                '現在可接受新的 LINE 訂單。'
              ].join('\n');

              await replyLineMessage(
                replyToken,
                replyText
              );

              await notifyOtherWorkingStaff(
                lineUserId,
                replyText
              );
            } catch (error) {
              await replyLineMessage(
                replyToken,
                [
                  '⚠️ 無法恢復接單。',
                  `原因：${error.message || '未知錯誤'}`
                ].join('\n')
              );
            }

            continue;
          }

          if (data.startsWith('staff_prepare|')) {
            const orderId =
              data.slice(
                'staff_prepare|'.length
              );

            try {
              const result =
                await transitionFormalOrderStatus(
                  orderId,
                  lineUserId,
                  '已接受',
                  '製作中'
                );

              const displayOrderNo =
                getOrderDisplayNo(
                  result.orderDoc
                );

              if (!result.duplicated) {
                try {
                  await pushCustomerStatusMessage(
                    orderId,
                    result.orderDoc,
                    buildCustomerPreparingMessage(
                      result.orderDoc
                    ),
                    'preparing'
                  );
                } catch (notifyError) {
                  console.error(
                    '已進入製作中，但通知客人失敗',
                    notifyError
                  );
                }
              }

              if (result.duplicated) {
                await replyLineMessage(
                  replyToken,
                  [
                    'ℹ️ 這筆訂單已經是製作中。',
                    `🧾 ${displayOrderNo}`
                  ].join('\n')
                );
              } else {
                await replyLineMessages(
                  replyToken,
                  [
                    makeStaffNextActionMessage(
                      [
                        '🧋 已開始製作！',
                        `🧾 ${displayOrderNo}`,
                        '📌 狀態：製作中',
                        `👤 操作人：${result.staff.name}`,
                        '',
                        '已通知客人。'
                      ].join('\n'),
                      orderId,
                      'staff_complete',
                      '🎉 完成訂單',
                      `完成訂單 ${displayOrderNo}`
                    )
                  ]
                );
              }
            } catch (error) {
              console.error(
                '切換製作中失敗',
                error
              );

              await replyLineMessage(
                replyToken,
                [
                  '⚠️ 無法開始製作。',
                  `原因：${error.message || '未知錯誤'}`
                ].join('\n')
              );
            }

            continue;
          }

          if (data.startsWith('staff_complete|')) {
            const orderId =
              data.slice(
                'staff_complete|'.length
              );

            try {
              const result =
                await transitionFormalOrderStatus(
                  orderId,
                  lineUserId,
                  '製作中',
                  '已完成'
                );

              const displayOrderNo =
                getOrderDisplayNo(
                  result.orderDoc
                );

              if (!result.duplicated) {
                try {
                  await pushCustomerStatusMessage(
                    orderId,
                    result.orderDoc,
                    buildCustomerCompletedMessage(
                      result.orderDoc
                    ),
                    'completed'
                  );
                } catch (notifyError) {
                  console.error(
                    '訂單已完成，但通知客人失敗',
                    notifyError
                  );
                }
              }

              await replyLineMessage(
                replyToken,
                result.duplicated
                  ? [
                      'ℹ️ 這筆訂單已經完成。',
                      `🧾 ${displayOrderNo}`
                    ].join('\n')
                  : [
                      '🎉 訂單完成！',
                      `🧾 ${displayOrderNo}`,
                      '📌 狀態：已完成',
                      `👤 操作人：${result.staff.name}`,
                      '',
                      '已通知客人。'
                    ].join('\n')
              );
            } catch (error) {
              console.error(
                '完成訂單失敗',
                error
              );

              await replyLineMessage(
                replyToken,
                [
                  '⚠️ 無法完成這筆訂單。',
                  `原因：${error.message || '未知錯誤'}`
                ].join('\n')
              );
            }

            continue;
          }

          if (data.startsWith('staff_accept|')) {
            const orderId =
              data.slice(
                'staff_accept|'.length
              );

            try {
              const accepted =
                await acceptFormalOrder(
                  orderId,
                  lineUserId
                );

              if (!accepted.duplicated) {
                try {
                  await notifyCustomerOrderAccepted(
                    orderId,
                    accepted.orderDoc,
                    accepted.acceptedByName
                  );
                } catch (
                  customerNotifyError
                ) {
                  console.error(
                    '訂單已接受，但通知客人失敗',
                    customerNotifyError
                  );
                }
              }

              const displayOrderNo =
                accepted.orderDoc
                  .displayOrderNo ||
                accepted.orderDoc
                  .orderId ||
                orderId;

              if (accepted.duplicated) {
                await replyLineMessage(
                  replyToken,
                  [
                    'ℹ️ 這筆訂單已經被接受。',
                    `🧾 ${displayOrderNo}`,
                    `目前狀態：已接受`,
                    `接單人：${accepted.acceptedByName}`
                  ].join('\n')
                );
              } else {
                await replyLineMessages(
                  replyToken,
                  [
                    makeStaffNextActionMessage(
                      [
                        '✅ 接單成功！',
                        `🧾 ${displayOrderNo}`,
                        `📌 狀態：已接受`,
                        `👤 接單人：${accepted.acceptedByName}`,
                        '',
                        '已同步通知客人。'
                      ].join('\n'),
                      orderId,
                      'staff_prepare',
                      '🧋 開始製作',
                      `開始製作 ${displayOrderNo}`
                    )
                  ]
                );
              }
            } catch (error) {
              console.error(
                '接受訂單失敗',
                error
              );

              await replyLineMessage(
                replyToken,
                [
                  '⚠️ 無法接受這筆訂單。',
                  `原因：${error.message || '未知錯誤'}`
                ].join('\n')
              );
            }

            continue;
          }

          if (data.startsWith('confirmdraft|')) {
            const draftId =
              data.slice('confirmdraft|'.length);

            const acceptanceState =
              await getOrderAcceptanceState();

            if (
              !acceptanceState.acceptingOrders
            ) {
              await replyLineMessage(
                replyToken,
                [
                  buildCustomerClosedMessage(
                    acceptanceState
                  ),
                  '',
                  '這份草稿仍會保留，但暫停期間不能正式送出。'
                ].join('\n')
              );
              continue;
            }

            try {
              const result =
                await createFormalOrderFromDraft(
                  draftId,
                  lineUserId
                );

              await clearLineSession(
                lineUserId
              );

              // 只有第一次建立正式訂單時才通知店員。
              // LINE 重送 confirm 不會重複通知。
              if (!result.duplicated) {
                try {
                  await notifyStaffForOrder(
                    result.orderId
                  );
                } catch (notifyError) {
                  console.error(
                    '正式訂單已建立，但通知店員失敗',
                    notifyError
                  );
                }
              }

              await replyLineMessage(
                replyToken,
                buildFormalOrderCreatedText(
                  result
                )
              );
            } catch (error) {
              console.error(
                '建立正式訂單失敗',
                error
              );

              await replyLineMessage(
                replyToken,
                [
                  '⚠️ 正式訂單建立失敗。',
                  '草稿仍然保留，沒有遺失。',
                  '',
                  `原因：${error.message || '未知錯誤'}`
                ].join('\n')
              );
            }

            continue;
          }

          if (data.startsWith('modifydraft|')) {
            const draftId =
              data.slice('modifydraft|'.length);

            await setLineSession(lineUserId, {
              mode: 'replace_order',
              draftId,
            });

            await replyLineMessage(
              replyToken,
              [
                '✏️ 請重新輸入完整訂單內容。',
                '送出後會覆蓋目前這份草稿。',
                '',
                '目前測試版請把飲品、糖冰、自取／外送資料一次輸入完整。'
              ].join('\n')
            );
            continue;
          }

          if (data.startsWith('canceldraft|')) {
            const draftId =
              data.slice('canceldraft|'.length);

            await getFirestoreDb()
              .collection('orderDrafts')
              .doc(draftId)
              .set({
                status: 'cancelled',
                cancelledAt:
                  FieldValue.serverTimestamp(),
                updatedAt:
                  FieldValue.serverTimestamp(),
              }, { merge: true });

            await clearLineSession(lineUserId);

            await replyLineMessage(
              replyToken,
              '❌ 已取消這份訂單草稿。\n目前沒有建立正式訂單。'
            );
            continue;
          }

          // 保留舊 V2 測試 postback 相容性
          if (data === 'cancel') {
            await replyLineMessage(
              replyToken,
              '❌ 已取消這份訂單草稿。\n\n目前仍是測試模式，沒有建立任何正式訂單。'
            );
            continue;
          }

          continue;
        }

        if (
          event.type !== 'message' ||
          event.message?.type !== 'text'
        ) {
          continue;
        }

        const userMsg = String(event.message.text || '').trim();
        const userId = event.source?.userId || '';

        if (
          [
            '以後都不用塑膠袋',
            '以後不用塑膠袋',
            '固定不用塑膠袋',
            '預設不用塑膠袋'
          ].includes(userMsg)
        ) {
          await setCustomerNoBagPreference(
            userId,
            true
          );

          await replyLineMessage(
            replyToken,
            '♻️ 已設定常客偏好：之後預設不需要塑膠袋。\n需要恢復時，輸入「恢復詢問塑膠袋」即可。'
          );
          continue;
        }

        if (
          [
            '恢復詢問塑膠袋',
            '取消不用塑膠袋',
            '取消塑膠袋偏好',
            '每次詢問塑膠袋'
          ].includes(userMsg)
        ) {
          await setCustomerNoBagPreference(
            userId,
            false
          );

          await replyLineMessage(
            replyToken,
            '✅ 已取消常客塑膠袋預設，之後點餐會恢復每次詢問。'
          );
          continue;
        }

        if (!userMsg) continue;

        if (
          [
            '接單控制',
            'LINE接單控制',
            'line接單控制',
            '接單狀態'
          ].includes(userMsg)
        ) {
          const state =
            await getOrderAcceptanceState();

          if (
            state.source ===
            'shift_closed'
          ) {
            await replyLineMessages(
              replyToken,
              [
                makeOrderControlMessage(
                  state
                )
              ]
            );
            continue;
          }

          const staff =
            await findActiveStaffByLineUserId(
              userId
            );

          if (!staff) {
            await replyLineMessage(
              replyToken,
              '⚠️ 只有今天上班且已綁定 LINE ID 的店員可以操作接單控制。'
            );
            continue;
          }

          await replyLineMessages(
            replyToken,
            [
              makeOrderControlMessage(
                state
              )
            ]
          );
          continue;
        }

        // V3.2：如果使用者正在「再加1杯」或「重新輸入完整訂單」
        // 優先處理該 Session，不建立新的獨立草稿。
        const activeSession =
          await getLineSession(userId);

        if (
          activeSession?.mode ===
          'human_handoff'
        ) {
          if (
            isHumanHandoffStillActive(
              activeSession
            )
          ) {
            await touchHumanHandoffSession(
              userId
            );

            console.log(
              'LINE text passthrough: human handoff active',
              {
                lineUserId: userId,
                orderId:
                  activeSession.orderId || '',
                idleTimeoutMinutes:
                  HUMAN_HANDOFF_IDLE_MINUTES,
              }
            );

            continue;
          }

          // V3.8.1：
          // 真人接手超過 15 分鐘無客人新訊息，
          // 下一則訊息自動恢復 Bot，並正常往下判斷是否為點餐。
          await clearLineSession(
            userId
          );

          console.log(
            'LINE human handoff auto resumed after idle timeout',
            {
              lineUserId: userId,
              idleTimeoutMinutes:
                HUMAN_HANDOFF_IDLE_MINUTES,
            }
          );
        }


        if (
          activeSession?.mode === 'waiting_add_one' &&
          activeSession?.draftId
        ) {
          const addedDrafts =
            parseOrderMessage(userMsg);

          const addedSummary =
            summarizeDrafts(addedDrafts);

          const addedItemHasIssue =
            addedDrafts.length === 0 ||
            addedDrafts.some(draft =>
              (draft.items || []).some(item =>
                Array.isArray(item.issues) &&
                item.issues.length > 0
              )
            );

          if (addedItemHasIssue) {
            await replyLineMessage(
              replyToken,
              '⚠️ 新增的飲料資料不完整，請重新輸入「1杯」完整飲料內容。'
            );
            continue;
          }

          if (addedSummary.drinkCount !== 1) {
            await replyLineMessage(
              replyToken,
              `⚠️ 目前辨識到 ${addedSummary.drinkCount} 杯。\n這一步只需要再加 1 杯，請重新輸入。`
            );
            continue;
          }

          const draftDoc =
            await getDraftDocument(
              activeSession.draftId
            );

          if (!draftDoc) {
            await clearLineSession(userId);
            await replyLineMessage(
              replyToken,
              '⚠️ 原本的訂單草稿已不存在，請重新輸入完整訂單。'
            );
            continue;
          }

          const targetDraftIndex =
            Math.max(
              0,
              Number(
                activeSession.targetDraftIndex || 0
              )
            );

          const mergedDrafts =
            mergeDrafts(
              draftDoc.drafts || [],
              addedDrafts,
              targetDraftIndex
            );

          const updated =
            await updateDraftDocument(
              activeSession.draftId,
              mergedDrafts,
              {
                fields: {
                  status: 'waiting_bag',
                  lastAddedMessage: userMsg,
                },
              }
            );

          await clearLineSession(userId);

          const addedName =
            addedDrafts[0]?.items?.[0]?.name ||
            '飲料';

          const targetPromo =
            updated.summary.promotion.perDraft
              ?.find(
                p =>
                  p.draftIndex ===
                  targetDraftIndex
              );

          const remainingReminder =
            (updated.summary.promotion.perDraft || [])
              .some(p => p.shouldRemindAddOne);

          const statusText = [
            `✅ 已加入到訂單 ${targetDraftIndex + 1}：${addedName} ×1`,
            targetPromo
              ? `🥤 訂單 ${targetDraftIndex + 1} 現在共 ${targetPromo.drinkCount} 杯`
              : '',
            targetPromo?.freeDrinkCount > 0
              ? `🎁 本單買10送1 ×${targetPromo.freeDrinkCount}，折抵 $${targetPromo.discountAmount}`
              : '',
            `💰 全部訂單優惠後合計：$${updated.summary.finalTotal}`
          ].filter(Boolean).join('\n');

          if (remainingReminder) {
            await getFirestoreDb()
              .collection('orderDrafts')
              .doc(activeSession.draftId)
              .set({
                status: 'waiting_promo_choice',
                updatedAt:
                  FieldValue.serverTimestamp(),
              }, { merge: true });

            await replyPromoChoice(
              replyToken,
              statusText +
                '\n\n仍有其他訂單只差 1 杯即可多享一次優惠。',
              activeSession.draftId,
              updated.summary.promotion
            );
            continue;
          }

          await proceedToBagStage(
            replyToken,
            activeSession.draftId,
            statusText
          );
          continue;
        }

        if (
          activeSession?.mode === 'replace_order' &&
          activeSession?.draftId
        ) {
          const replacementDrafts =
            parseOrderMessage(userMsg);

          const replacementSummary =
            summarizeDrafts(replacementDrafts);

          if (
            replacementDrafts.length === 0 ||
            replacementSummary.hasIssue
          ) {
            await replyLineMessage(
              replyToken,
              '⚠️ 新訂單資料仍有缺漏，請重新輸入完整內容。'
            );
            continue;
          }

          await updateDraftDocument(
            activeSession.draftId,
            replacementDrafts,
            {
              bagQty: 0,
              fields: {
                status:
                  replacementSummary.promotion.shouldRemindAddOne
                    ? 'waiting_promo_choice'
                    : 'waiting_bag',
                rawMessage: userMsg,
              },
            }
          );

          await clearLineSession(userId);

          const replacementText =
            buildDraftReply(replacementDrafts);

          if (
            replacementSummary.promotion.shouldRemindAddOne
          ) {
            await replyPromoChoice(
              replyToken,
              replacementText,
              activeSession.draftId,
              replacementSummary.promotion
            );
          } else {
            await getFirestoreDb()
              .collection('orderDrafts')
              .doc(activeSession.draftId)
              .set({
                status: 'waiting_bag',
                updatedAt:
                  FieldValue.serverTimestamp(),
              }, { merge: true });

            await proceedToBagStage(
              replyToken,
              activeSession.draftId,
              replacementText
            );
          }
          continue;
        }

        const normalizedIdCommand = userMsg
          .replace(/[’'`]/g, '')
          .replace(/\s+/g, '')
          .toUpperCase();

        if (
          normalizedIdCommand === '查ID' ||
          normalizedIdCommand === 'MYID'
        ) {
          await replyLineMessage(
            replyToken,
            `您的員工 ID 是：\n\n${userId}\n\n(請長按複製，貼到排班系統設定頁)`
          );
          continue;
        }

        if (PASSTHROUGH_KEYWORDS.has(userMsg)) {
          continue;
        }

        // V3.6.3：先判斷「是否真的在點餐」。
        // 一般聊天、詢問、意見反饋、客訴，不由點餐 Bot 回覆，
        // 保留給 LINE@ 原有關鍵字/人工客服流程。
        if (!isLikelyOrderMessage(userMsg)) {
          console.log(
            'LINE text passthrough: non-order intent',
            {
              lineUserId: userId,
              textPreview:
                userMsg.slice(0, 120),
              signals:
                getOrderIntentSignals(
                  userMsg
                ),
            }
          );
          continue;
        }

        // 只有確定是點餐訊息，才檢查門市目前是否暫停接單。
        const acceptanceState =
          await getOrderAcceptanceState();

        if (
          !acceptanceState.acceptingOrders
        ) {
          await replyLineMessage(
            replyToken,
            buildCustomerClosedMessage(
              acceptanceState
            )
          );
          continue;
        }

        const drafts = parseOrderMessage(userMsg);

        // 已判定有點餐意圖，但解析不到品項，才提示正確點餐格式。
        if (drafts.length === 0) {
          await replyLineMessage(
            replyToken,
            [
              '🧋 有收到您的點餐需求，但目前沒有成功辨識商品。',
              '',
              '可以像這樣輸入：',
              '綠茶*2無糖去冰，我過去拿',
              '奶香金萱2杯微糖微冰',
              '西瓜烏龍*3微糖微冰，幫我送 東山路一段189-19號',
              '',
              '若您是在反映問題或提供意見，可直接輸入內容，系統不會建立訂單。'
            ].join('\n')
          );
          continue;
        }

        let savedDraft;

        try {
          savedDraft =
            await saveOrderDraftToFirestore({
              event,
              lineUserId: userId,
              rawMessage: userMsg,
              drafts,
            });
        } catch (error) {
          console.error(
            'Firestore 訂單草稿寫入失敗:',
            error
          );

          await replyLineMessage(
            replyToken,
            [
              '⚠️ 訂單內容已辨識，但測試草稿寫入 Firestore 失敗。',
              '目前不會成立正式訂單。',
              '',
              '請通知店家檢查系統。'
            ].join('\n')
          );
          continue;
        }

        const replyText =
          buildDraftReply(drafts);

        const currentSummary =
          summarizeDrafts(drafts);

        if (currentSummary.hasIssue) {
          const attemptCount =
            await incrementOrderCorrectionAttempt(
              userId,
              savedDraft.draftId
            );

          if (attemptCount < 2) {
            await replyLineMessage(
              replyToken,
              [
                replyText,
                '',
                '⚠️ 有資料需要補充，請再修正一次即可。'
              ].join('\n')
            );
            continue;
          }

          try {
            const handoffResult =
              await createHumanReviewOrderFromDraft(
                savedDraft.draftId,
                userId
              );

            await setHumanHandoffSession(
              userId,
              handoffResult.orderId,
              savedDraft.draftId
            );

            try {
              await notifyStaffForHumanReview(
                handoffResult.orderId
              );
            } catch (notifyError) {
              console.error(
                '待人工確認訂單已建立，但通知店員失敗',
                notifyError
              );
            }

            await replyLineMessage(
              replyToken,
              [
                buildHumanHandoffCustomerText(),
                '',
                `🧾 訂單編號：${
                  (handoffResult.displayOrderNos || [])
                    .join('、') ||
                  handoffResult.orderId
                }`
              ].join('\n')
            );
          } catch (error) {
            console.error(
              '建立待人工確認訂單失敗',
              error
            );

            await setHumanHandoffSession(
              userId,
              '',
              savedDraft.draftId
            );

            await replyLineMessage(
              replyToken,
              [
                '🙋 已轉真人協助',
                '',
                '這筆訂單系統沒有成功辨識完整，',
                '請直接繼續留言，店員會人工協助。'
              ].join('\n')
            );
          }

          continue;
        }

        // V3.7.0：
        // 辨識完整後直接建立正式訂單。
        // 不再詢問塑膠袋，也不再顯示第二次最終確認。
        await getFirestoreDb()
          .collection('orderDrafts')
          .doc(savedDraft.draftId)
          .set({
            status: 'ready_to_formalize',
            bags: {
              qty: 0,
              unitPrice: 1,
              subtotal: 0,
            },
            updatedAt:
              FieldValue.serverTimestamp(),
          }, { merge: true });

        try {
          const formalResult =
            await createFormalOrderFromDraft(
              savedDraft.draftId,
              userId
            );

          try {
            await notifyStaffForOrder(
              formalResult.orderId
            );
          } catch (notifyError) {
            console.error(
              '正式訂單已建立，但通知店員失敗',
              notifyError
            );
          }

          const submittedText = [
            buildDraftReply(drafts),
            '',
            `✅ 已送出｜${(formalResult.displayOrderNos || []).join('、') || formalResult.orderId}`,
            '※ 實際金額依發票開立金額為主。'
          ].join('\n');

          await replyLineMessage(
            replyToken,
            submittedText
          );


          await clearLineSession(
            userId
          );
        } catch (error) {
          console.error(
            'V3.7.0 自動正式送單失敗',
            error
          );

          await replyLineMessage(
            replyToken,
            [
              replyText,
              '',
              '⚠️ 訂單尚未正式送出，請稍後再試。'
            ].join('\n')
          );
        }
      }

      return res.status(200).send('OK');
    }

    // --------------------------------------------------
    // B. 班表 APP → LINE 員工通知
    // 必須帶 Firebase Authentication ID Token
    // --------------------------------------------------
    const firebaseAuthResult =
      await verifyFirebaseRequest(req);

    if (!firebaseAuthResult.ok) {
      return res
        .status(firebaseAuthResult.status)
        .send(firebaseAuthResult.error);
    }

    let body;

    try {
      body = JSON.parse(rawBody);
    } catch (error) {
      return res.status(400).send('Invalid JSON');
    }

    const { to, messages } = body || {};

    if (to && messages) {
      await sendLinePush(to, messages);

      console.log(
        'LINE Push authorized by Firebase user:',
        firebaseAuthResult.user.uid
      );

      return res.status(200).send('Sent');
    }

    return res.status(200).send('No Action');

  } catch (error) {
    console.error('LINE Webhook Error:', error);
    return res.status(500).send('Internal Server Error');
  }
}

function verifyLineSignature(rawBody, signature, channelSecret) {
  const expectedSignature = crypto
    .createHmac('sha256', channelSecret)
    .update(rawBody, 'utf8')
    .digest('base64');

  const expectedBuffer = Buffer.from(expectedSignature);
  const actualBuffer = Buffer.from(signature);

  if (expectedBuffer.length !== actualBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

async function readRawBody(req) {
  const chunks = [];

  for await (const chunk of req) {
    chunks.push(
      Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk)
    );
  }

  return Buffer.concat(chunks).toString('utf8');
}


// ==========================================
// LINE API
// ==========================================
async function sendLinePush(to, messages) {
  if (!CHANNEL_ACCESS_TOKEN) {
    throw new Error('缺少 LINE_CHANNEL_ACCESS_TOKEN');
  }

  const response = await fetch(
    'https://api.line.me/v2/bot/message/multicast',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({ to, messages }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `LINE multicast 發送失敗：${response.status} ${errorText}`
    );
  }
}

async function replyLineMessages(replyToken, messages) {
  if (!CHANNEL_ACCESS_TOKEN) {
    throw new Error('缺少 LINE_CHANNEL_ACCESS_TOKEN');
  }

  const response = await fetch(
    'https://api.line.me/v2/bot/message/reply',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${CHANNEL_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        replyToken,
        messages,
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(
      `LINE Reply 發送失敗：${response.status} ${errorText}`
    );
  }
}

async function replyLineMessage(replyToken, text) {
  return replyLineMessages(
    replyToken,
    [{ type: 'text', text }]
  );
}

async function replyOrderDraft(replyToken, text, originalMsg, hasIssue) {
  // LINE Postback data 與 fillInText 上限 300 字元。
  // 留一點空間給 action prefix。
  const canCarryOriginal = originalMsg.length <= 285;

  const items = [];

  if (!hasIssue && canCarryOriginal) {
    items.push({
      type: 'action',
      action: {
        type: 'postback',
        label: '✅ 確認訂單',
        data: `confirm|${originalMsg}`,
        displayText: '確認訂單'
      }
    });
  }

  if (canCarryOriginal) {
    items.push({
      type: 'action',
      action: {
        type: 'postback',
        label: '✏️ 修改訂單',
        data: `modify|${originalMsg}`,
        displayText: '修改訂單',
        inputOption: 'openKeyboard',
        fillInText: originalMsg
      }
    });
  }

  items.push({
    type: 'action',
    action: {
      type: 'postback',
      label: '❌ 取消',
      data: 'cancel',
      displayText: '取消訂單'
    }
  });

  const suffix = !canCarryOriginal
    ? '\n\n⚠️ 這筆訊息較長，測試版暫不提供確認／修改按鈕，請直接重新輸入。'
    : hasIssue
      ? '\n\n⚠️ 資料尚有缺漏，因此暫不顯示「確認訂單」。'
      : '';

  return replyLineMessages(
    replyToken,
    [{
      type: 'text',
      text: `${text}${suffix}`,
      quickReply: {
        items
      }
    }]
  );
}


// ==========================================
// V1.7 訂單解析核心
// ==========================================

const SUGAR_ALIASES = {
  '正常甜度': '正常糖',
  '正常甜': '正常糖',
  '正常糖': '正常糖',
  '全糖': '正常糖',
  '少糖': '少糖',
  '少堂': '少糖',
  '半糖': '半糖',
  '半堂': '半糖',
  '微糖': '微糖',
  '微堂': '微糖',
  '為唐': '微糖',
  '微唐': '微糖',
  '為糖': '微糖',
  '一分糖': '一分糖',
  '1分糖': '一分糖',
  '一分': '一分糖',
  '1分': '一分糖',
  '無糖': '無糖',
  '無堂': '無糖',
  '0糖': '無糖',
  '零糖': '無糖',
};

const ICE_ALIASES = {
  '完全去冰': '完全去冰',
  '正常冰': '正常冰',
  '正常兵': '正常冰',
  '少冰': '少冰',
  '少兵': '少冰',
  '微冰': '微冰',
  '微兵': '微冰',
  '為兵': '微冰',
  '為冰': '微冰',
  '威冰': '微冰',
  '去冰': '去冰',
  '去兵': '去冰',
  '趣冰': '去冰',
};

const TEMP_ALIASES = {
  '常溫': '常溫',
  '熱飲': '熱',
  '做熱': '熱',
  '熱的': '熱',
  '溫飲': '溫',
  '溫的': '溫',
  '冷飲': '冷',
  '冷的': '冷',
};

function normalizePunctuation(text) {
  return String(text || '')
    .replace(/[，、；;]/g, ',')
    .replace(/[。]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeFulfillment(text) {
  return String(text || '')
    .replaceAll('自娶', '自取')
    .replaceAll('我過去拿', '自取')
    .replaceAll('等等過去拿', '自取')
    .replaceAll('等一下過去拿', '自取')
    .replaceAll('等等去拿', '自取')
    .replaceAll('等一下去拿', '自取')
    .replaceAll('我等等拿', '自取')
    .replaceAll('我等一下拿', '自取')
    .replaceAll('我現在過去', '自取')
    .replaceAll('我去拿', '自取')
    .replaceAll('自己拿', '自取')
    .replaceAll('108杯烏龍鮮奶茶', '108焙烏龍鮮奶茶')
    .replaceAll('108焙烏龍鮮奶茶', '108焙烏龍鮮奶茶')
    .replaceAll('清茶', '青茶');
}

function chineseNumber(value) {
  if (!value) return null;
  if (/^\d+$/.test(value)) return parseInt(value, 10);

  const map = {
    '一': 1, '二': 2, '兩': 2, '三': 3, '四': 4,
    '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
  };

  if (value === '十') return 10;

  if (value.includes('十')) {
    const [a, b] = value.split('十');
    return (a ? map[a] : 1) * 10 + (b ? map[b] : 0);
  }

  return map[value] || null;
}

function activeNames() {
  const result = [];

  for (const product of PRODUCTS) {
    if (!product.active) continue;

    result.push({
      text: product.name,
      product
    });

    for (const alias of product.aliases || []) {
      if (alias) {
        result.push({
          text: alias,
          product
        });
      }
    }
  }

  return result.sort((a, b) => b.text.length - a.text.length);
}

// V3.8.5：找奶茶類可以 +$10 升級鮮奶。
// 從既有商品主檔推導客人的口語品名，不建立新的售價主檔。
// 既有「找鮮奶」正式品項優先，不可再次加價。
const FRESH_MILK_UPGRADE_PRICE = 10;

function freshMilkUpgradeAliases(product) {
  if (!product.active || product.category !== '找奶茶') return [];
  const aliases = new Set();
  const baseNames = [product.name, ...(product.aliases || [])];
  for (const name of baseNames) {
    if (name.endsWith('奶茶')) {
      aliases.add(name.slice(0, -2) + '鮮奶茶');
    }
    if (name.endsWith('奶綠')) {
      aliases.add(name.slice(0, -2) + '鮮奶綠');
    }
  }
  return [...aliases];
}

function freshMilkUpgradeDisplayName(product, matched) {
  if (matched && matched.includes('鮮奶')) return matched;
  if (product.name.endsWith('奶茶')) {
    return product.name.slice(0, -2) + '鮮奶茶';
  }
  if (product.name === '奶茶/奶綠') return '鮮奶茶';
  return `${product.name}（升級鮮奶）`;
}

function explicitFreshMilkUpgrade(segment) {
  return /(?:升級|改成|換成|換|改|用|做成)\s*(?:鮮奶|鮮乳)|(?:鮮奶|鮮乳)\s*(?:升級|取代奶精)/.test(segment);
}

function freshMilkUpgradeRequest() {
  return {
    type: 'fresh_milk_upgrade',
    label: '升級鮮奶',
    detail: '原奶茶改鮮奶',
    qty: 1,
    unitPrice: FRESH_MILK_UPGRADE_PRICE,
    subtotal: FRESH_MILK_UPGRADE_PRICE,
    pricingStatus: 'configured',
  };
}

function findProductHits(text) {
  const hits = [];

  // 從「找奶茶」生成口語升級品名，例如粉粿鮮奶茶。
  // 已在正式主檔的完整名稱（如珍珠鮮奶茶）不可重複升級。
  const officialNames = new Set(activeNames().map(entry => entry.text));
  for (const product of PRODUCTS) {
    for (const name of freshMilkUpgradeAliases(product)) {
      if (officialNames.has(name)) continue;
      let pos = 0;
      while ((pos = text.indexOf(name, pos)) >= 0) {
        hits.push({
          pos,
          len: name.length,
          matched: name,
          product,
          freshMilkUpgrade: true,
        });
        pos += name.length;
      }
    }
  }

  for (const entry of activeNames()) {
    let pos = 0;

    while ((pos = text.indexOf(entry.text, pos)) >= 0) {
      hits.push({
        pos,
        len: entry.text.length,
        matched: entry.text,
        product: entry.product,
      });

      pos += entry.text.length;
    }
  }

  hits.sort((a, b) => a.pos - b.pos || b.len - a.len);

  const result = [];

  for (const hit of hits) {
    const overlaps = result.some(existing =>
      !(hit.pos + hit.len <= existing.pos ||
        hit.pos >= existing.pos + existing.len)
    );

    if (!overlaps) result.push(hit);
  }

  return result.sort((a, b) => a.pos - b.pos);
}

function quantityAround(text, hit) {
  const before = text.slice(
    Math.max(0, hit.pos - 16),
    hit.pos
  );

  const after = text.slice(
    hit.pos + hit.len,
    hit.pos + hit.len + 40
  );

  // 商品名稱前面的數量：
  // 2綠茶 / 2杯綠茶 / 2*綠茶
  let match = before.match(
    /(\d+|[一二兩三四五六七八九十]+)\s*(?:杯|瓶|[xX×*])?\s*$/
  );

  if (match) {
    const qty = chineseNumber(match[1]);
    if (qty && qty <= 300) return qty;
  }

  // 商品名稱後直接數量：
  // 綠茶*2 / 綠茶x2 / 綠茶2杯
  match = after.match(
    /^\s*(?:[xX×*]\s*)?(\d+|[一二兩三四五六七八九十]+)\s*(?:杯|瓶)?/
  );

  if (match) {
    const qty = chineseNumber(match[1]);
    if (qty && qty <= 300) return qty;
  }

  // V3.2.3：
  // 綠茶加珍珠*2 / 綠茶加珍珠2杯
  // 視為「綠茶+珍珠，共2杯」
  // 但「珍珠雙份 / 雙份珍珠」不套這條。
  const toppingNames = TOPPINGS
    .flatMap(t => t.aliases || [t.name])
    .sort((a, b) => b.length - a.length);

  for (const toppingName of toppingNames) {
    const escaped = toppingName
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const toppingQtyRegex = new RegExp(
      `(?:加)?${escaped}(?:\\s*[xX×*]\\s*(\\d+|[一二兩三四五六七八九十]+)\\s*杯?|\\s*(\\d+|[一二兩三四五六七八九十]+)\\s*杯)`
    );

    const m = after.match(toppingQtyRegex);

    if (m) {
      const nearby = after.slice(
        Math.max(0, m.index - 6),
        m.index + m[0].length + 6
      );

      if (
        !nearby.includes('雙份') &&
        !nearby.includes('兩份') &&
        !nearby.includes('2份')
      ) {
        const qty = chineseNumber(m[1] || m[2]);
        if (qty && qty <= 300) return qty;
      }
    }
  }

  return 1;
}


function quantityFromSegment(
  fullText,
  hit,
  segment
) {
  const text =
    String(segment || '');

  // V3.6.4：
  // 商品後面即使先寫糖冰，最後才寫 *2 / x2 / ×2，
  // 仍視為這個商品的杯數。
  // 例如：
  // 108無糖去冰*2
  // 紅茶無糖去冰x1
  // 冷泡無糖少冰×3
  const suffixMatch =
    text.match(
      /(?:[xX×*]\s*)(\d+|[一二兩三四五六七八九十]+)\s*(?:杯|瓶)?(?=\s*(?:正常糖|少糖|半糖|微糖|一分糖|無糖|正常冰|少冰|微冰|去冰|完全去冰|常溫|溫|熱|加|[，,;；]|$))/
    );

  if (suffixMatch) {
    const qty =
      chineseNumber(
        suffixMatch[1]
      );

    if (
      qty &&
      qty <= 300
    ) {
      return qty;
    }
  }

  // 杯數僅可讀取此品項所屬行，禁止下一行的「珍珠兩匙」
  // 或前一行的 *2 影響本行杯數。
  const lineBefore = fullText
    .slice(Math.max(0, hit.pos - 24), hit.pos)
    .split(/[,，;；\n]/).pop();
  const scopedText = lineBefore + text;
  return quantityAround(
    scopedText,
    { pos: lineBefore.length, len: hit.len }
  );
}

function sizeFrom(segment, product) {
  // 瓶裝優先，避免「1瓶」被當成數量後漏掉尺寸。
  if (/瓶裝|瓶/.test(segment)) return '瓶';
  if (/(^|[^A-Za-z])M([^A-Za-z]|$)|中杯|小杯/i.test(segment)) return 'M';
  if (/(^|[^A-Za-z])L([^A-Za-z]|$)|大杯/i.test(segment)) return 'L';

  return product.defaultSize || 'L';
}

// V3.8.3：台灣飲料店常見的「糖度一字＋冰量一字」簡寫。
// 僅在商品名稱後的規格區辨識，不改寫客人原文。
const COMPACT_SUGAR_ICE = {
  '無少': ['無糖', '少冰'],
  '無微': ['無糖', '微冰'],
  '無去': ['無糖', '去冰'],
  '微少': ['微糖', '少冰'],
  '微微': ['微糖', '微冰'],
  '微去': ['微糖', '去冰'],
  '半少': ['半糖', '少冰'],
  '半微': ['半糖', '微冰'],
  '半去': ['半糖', '去冰'],
  '少少': ['少糖', '少冰'],
  '少微': ['少糖', '微冰'],
  '少去': ['少糖', '去冰'],
  '一少': ['一分糖', '少冰'],
  '一微': ['一分糖', '微冰'],
  '一去': ['一分糖', '去冰'],
  '正少': ['正常糖', '少冰'],
  '正微': ['正常糖', '微冰'],
  '正去': ['正常糖', '去冰'],
};

function compactSugarIceFrom(segment) {
  const text = String(segment || '');
  // 避免將商品名稱內的字誤判成規格。
  const match = text.match(
    /(?:^|[\s,，、;；杯瓶]|\d)(無少|無微|無去|微少|微微|微去|半少|半微|半去|少少|少微|少去|一少|一微|一去|正少|正微|正去)(?=$|[\s,，、;；]|\d)/
  );
  if (!match) return null;
  const [sugar, ice] = COMPACT_SUGAR_ICE[match[1]];
  return { sugar, ice, code: match[1] };
}

function sugarFrom(segment) {
  const compact = compactSugarIceFrom(segment);
  if (compact) return compact.sugar;
  for (const [raw, normalized] of Object.entries(SUGAR_ALIASES)) {
    if (segment.includes(raw)) return normalized;
  }
  return '';
}

function iceFrom(segment) {
  const compact = compactSugarIceFrom(segment);
  if (compact) return compact.ice;
  // 長字串優先，避免完全去冰先被「去冰」截走。
  const keys = Object.keys(ICE_ALIASES)
    .sort((a, b) => b.length - a.length);

  for (const raw of keys) {
    if (segment.includes(raw)) return ICE_ALIASES[raw];
  }

  return '';
}

function tempFrom(segment) {
  for (const [raw, normalized] of Object.entries(TEMP_ALIASES)) {
    if (segment.includes(raw)) return normalized;
  }
  return '冷';
}

function sugarRank(sugar) {
  return {
    '無糖': 0,
    '一分糖': 1,
    '微糖': 2,
    '半糖': 3,
    '少糖': 4,
    '正常糖': 5,
  }[sugar] ?? 99;
}

function globalModifiers(text) {
  const markers = ['全部', '通通', '全都', '都', '皆'];

  let position = -1;

  for (const marker of markers) {
    position = Math.max(position, text.lastIndexOf(marker));
  }

  if (position < 0) {
    return { sugar: '', ice: '', temp: '' };
  }

  const tail = text.slice(position);
  const temp = tempFrom(tail);

  return {
    sugar: sugarFrom(tail),
    ice: iceFrom(tail),
    temp: temp !== '冷' ? temp : '',
  };
}

function validateItem(item) {
  const product = PRODUCTS.find(p => p.id === item.productId);
  const issues = [];

  if (!product) return ['商品不存在'];

  if (!product.sizes?.[item.size]) {
    const available = Object.keys(product.sizes || {}).join(' / ') || '無';
    issues.push(`沒有 ${item.size} 尺寸，可選：${available}`);
  }

  // 糖度
  if (product.sugarMode === '固定') {
    item.sugar = product.fixedSugar || '固定甜度（依標準配方）';
  } else {
    if (!item.sugar) {
      issues.push('缺糖度');
    }

    if (
      product.minSugar &&
      item.sugar &&
      sugarRank(item.sugar) < sugarRank(product.minSugar)
    ) {
      issues.push(`最低糖度為 ${product.minSugar}`);
    }

    if (
      Array.isArray(product.sugarOptions) &&
      product.sugarOptions.length &&
      item.sugar &&
      !product.sugarOptions.includes(item.sugar)
    ) {
      issues.push(`不可選 ${item.sugar}`);
    }
  }

  // 冰沙
  if (product.slush || product.iceMode === '冰沙固定') {
    if (
      item.requestedTemp &&
      ['常溫', '溫', '熱'].includes(item.requestedTemp)
    ) {
      issues.push('冰沙只能做冷飲');
    }

    if (
      item.requestedIce &&
      ['去冰', '完全去冰'].includes(item.requestedIce)
    ) {
      issues.push('冰沙無法去冰');
    }

    item.temp = '冷';
    item.ice = product.fixedIce || '冰沙';
    return issues;
  }

  // 溫度
  if (!product.temp?.[item.temp]) {
    issues.push(`不可做${item.temp}`);
  }

  // 常溫 / 溫 / 熱，不再要求冰量
  if (['常溫', '溫', '熱'].includes(item.temp)) {
    item.ice = '';
    return issues;
  }

  // 冷飲冰量
  if (product.iceMode === '固定') {
    item.ice = product.fixedIce || '固定冰量（依標準配方）';
  } else {
    if (!item.ice) {
      issues.push('缺冰量');
    }

    if (
      Array.isArray(product.iceOptions) &&
      product.iceOptions.length &&
      item.ice &&
      !product.iceOptions.includes(item.ice)
    ) {
      issues.push(`不可選 ${item.ice}`);
    }
  }

  return issues;
}

function extractAddress(text) {
  // 目前先抓常見台灣路/街/大道地址。
  const match = String(text || '').match(
    /([\u4e00-\u9fa5A-Za-z0-9\-]{2,35}(?:路|街|大道)(?:[一二三四五六七八九十0-9]+段)?(?:[0-9一二三四五六七八九十]+巷)?(?:[0-9一二三四五六七八九十]+弄)?[0-9\-]+號)/
  );

  return match ? match[1] : '';
}

function splitOrderBlocks(raw) {
  const normalized = normalizeFulfillment(raw);
  const lines = normalized
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean);

  const blocks = [];
  let current = [];

  const isFulfillmentOrAddress = line =>
    line.includes('自取') ||
    line.includes('外送') ||
    line.includes('幫我送') ||
    Boolean(extractAddress(line));

  const isFollowingDeliveryMeta = line =>
    /^(?:地址|送達地址|聯絡電話|聯絡手機|電話|手機|備註|收件人|聯絡人)\s*[:：]?/.test(line) ||
    Boolean(extractAddress(line));

  const flush = () => {
    if (current.length) {
      blocks.push(current.join('，'));
      current = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    current.push(line);

    // 單獨的「外送／自取」若出現在品項之前，
    // 是這張訂單的取餐方式，不是訂單結束符號。
    const hasProduct = findProductHits(
      normalizePunctuation(current.join('，'))
    ).length > 0;
    if (!hasProduct || !isFulfillmentOrAddress(line)) {
      continue;
    }

    // 取餐方式之後可能還有地址、聯絡電話等，
    // 必須留在同一張訂單內，不能提前切掉。
    const nextLine = lines[i + 1] || '';
    if (nextLine && isFollowingDeliveryMeta(nextLine)) {
      continue;
    }

    flush();
  }

  flush();
  return blocks.length ? blocks : [normalized];
}

function extractDeliveryMeta(raw) {
  const text = String(raw || '');

  let phone = '';
  let contactName = '';
  let deliveryNote = '';

  const phoneMatch = text.match(
    /(?:聯絡電話|聯絡手機|電話|手機)\s*[:：]?\s*(09\d{2}[-\s]?\d{3}[-\s]?\d{3})\s*([^\n，,。]*)?/i
  );

  if (phoneMatch) {
    phone = String(phoneMatch[1] || '')
      .replace(/[\s-]/g, '');

    contactName = String(phoneMatch[2] || '')
      .trim()
      .replace(/[，,。].*$/, '');
  }

  const addressMatch = text.match(
    /(?:地址)\s*[:：]\s*([^\n]+)/
  );

  if (addressMatch) {
    const fullAddressLine =
      String(addressMatch[1] || '').trim();

    const mainAddress =
      extractAddress(fullAddressLine);

    if (mainAddress) {
      deliveryNote =
        fullAddressLine
          .replace(mainAddress, '')
          .replace(
            /[，,、\s]*(?:聯絡電話|聯絡手機|電話|手機)\s*[:：]?\s*09\d{2}[-\s]?\d{3}[-\s]?\d{3}\s*[^，,。]*/i,
            ''
          )
          .trim()
          .replace(/^[，,、\s]+/, '')
          .replace(/[，,、\s]+$/, '');
    } else {
      deliveryNote =
        fullAddressLine;
    }
  }

  // 允許「外送\n食見生活-東山店」的地標名稱保留下來；
  // 只當送達地點線索，不當成已核實的街道地址。
  if (!deliveryNote) {
    const landmarkMatch = text.match(
      /(?:^|[，,\n])\s*(?:外送|送到)\s*[，,\n]\s*([^，,\n]{2,40}(?:店|門市|社區|大樓|公司|學校))(?=[，,\n]|$)/
    );
    if (landmarkMatch) deliveryNote = landmarkMatch[1].trim();
  }

  if (!deliveryNote) {
    const placeMatch = text.match(
      /(?:^|[，,\s])([\u4e00-\u9fa5A-Za-z0-9]{2,20}(?:新村|社區|大樓|公司|學校|醫院|診所|工廠|門市))(?:[，,\s]|$)/
    );

    if (placeMatch) {
      deliveryNote =
        String(placeMatch[1] || '').trim();
    }
  }

  // 例如「食見生活東山店\n外送」：保留店名作送達地點線索，
  // 但沒有完整地址時仍須請客人補地址，不得自動猜測。
  if (!deliveryNote && /(?:^|[，,\n])\s*外送(?:[，,\n]|$)/.test(text)) {
    const lines = text.split(/[，,\n]/).map(v => v.trim()).filter(Boolean);
    const index = lines.findIndex(v => v === '外送');
    const before = index > 0 ? lines[index - 1] : '';
    if (/(?:店|門市|社區|大樓|學校|公司|新村)$/.test(before)) {
      deliveryNote = before;
    }
  }

  const introMatch = text.match(
    /我這邊是\s*([^，,\n。～~]+)/
  );

  const locationLabel =
    introMatch
      ? String(introMatch[1] || '').trim()
      : '';

  if (
    locationLabel &&
    !deliveryNote.includes(locationLabel)
  ) {
    deliveryNote =
      deliveryNote
        ? `${locationLabel}｜${deliveryNote}`
        : locationLabel;
  }

  return {
    phone,
    contactName,
    deliveryNote,
  };
}

function specialRequestsTotal(requests) {
  return (requests || []).reduce(
    (sum, request) =>
      sum +
      Number(request.unitPrice || 0) *
      Number(request.qty || 0),
    0
  );
}

function specialRequestsFromSegment(
  segment,
  product
) {
  const requests = [];
  const text = String(segment || '');
  const isCheeseFoamDrink =
    String(product?.name || '')
      .includes('奶蓋');

  if (
    /(雙倍奶蓋|奶蓋雙倍|雙份奶蓋|奶蓋雙份|兩份奶蓋)/.test(text)
  ) {
    if (isCheeseFoamDrink) {
      requests.push({
        type: 'extra_cheese_foam',
        label: '雙倍奶蓋',
        detail: '原有1份＋加1份奶蓋',
        qty: 1,
        unitPrice: 5,
        subtotal: 5,
        pricingStatus: 'configured',
      });
    } else {
      requests.push({
        type: 'double_cheese_foam',
        label: '雙倍奶蓋',
        detail: '非奶蓋飲品的雙倍奶蓋需人工確認份數',
        qty: 0,
        unitPrice: 0,
        subtotal: 0,
        pricingStatus: 'needs_review',
      });
    }
  }

  return requests;
}

function specialRequestIssues(requests) {
  const issues = [];

  for (const request of requests || []) {
    if (
      request.pricingStatus ===
      'needs_review'
    ) {
      issues.push(
        `${request.label}需人工確認`
      );
    }
  }

  return issues;
}

// 同品項多杯但糖冰不同，例如「甘蔗青2瓶1微少1半少」。
// 僅在各規格的數量總和等於品項杯數時拆開，避免猜測。
function expandCompactPerCupSpecs(item, segment) {
  const qty = Number(item.qty || 0);
  if (qty < 2) return [item];
  const tail = String(segment || '').slice(item.name.length);
  const matchParts = [...tail.matchAll(
    /([1-9]\d*)\s*(無少|無微|無去|微少|微微|微去|半少|半微|半去|少少|少微|少去|一少|一微|一去|正少|正微|正去)/g
  )];
  if (!matchParts.length) return [item];
  const specifiedQty = matchParts.reduce((n, match) => n + Number(match[1]), 0);
  if (specifiedQty !== qty) {
    return [{
      ...item,
      issues: [...(item.issues || []), '不同糖冰的杯數合計不符，需人工確認'],
    }];
  }
  return matchParts.map(match => {
    const [sugar, ice] = COMPACT_SUGAR_ICE[match[2]];
    const next = {
      ...item,
      qty: Number(match[1]),
      sugar,
      ice,
      requestedIce: ice,
      issues: [],
    };
    const product = PRODUCTS.find(p => p.id === item.productId);
    next.issues = [
      ...validateItem(next),
      ...specialRequestIssues(next.specialRequests),
    ];
    return next;
  });
}

function parseOrderBlock(raw) {
  const deliveryMeta =
    extractDeliveryMeta(raw);

  const text = normalizePunctuation(
    normalizeFulfillment(raw)
  );

  const hits = findProductHits(text);
  const global = globalModifiers(text);
  const items = [];

  hits.forEach((hit, index) => {
    const nextPos =
      index < hits.length - 1
        ? hits[index + 1].pos
        : text.length;

    const segment = text.slice(hit.pos, nextPos).split(',')[0];
    const product = hit.product;

    let sugar = sugarFrom(segment) || global.sugar;
    let ice = iceFrom(segment) || global.ice;
    let temp = tempFrom(segment);

    if (temp === '冷' && global.temp) {
      temp = global.temp;
    }

    const size = sizeFrom(segment, product);

    const toppingSegment =
      segment.slice(hit.len);

    const builtInToppings =
      getBuiltInToppingNames(
        product
      );

    const toppings =
      findToppingsInSegment(
        toppingSegment
      ).filter(topping => {
        if (
          !builtInToppings.has(
            topping.name
          )
        ) {
          return true;
        }

        const escaped =
          topping.name.replace(
            /[.*+?^${}()|[\]\\]/g,
            '\\$&'
          );

        return new RegExp(
          `(?:加|追加|再加|多加|另外加|額外加)\\s*${escaped}`
        ).test(
          toppingSegment
        );
      });

    const specialRequests =
      specialRequestsFromSegment(
        segment,
        product
      );

    const isFreshMilkUpgrade =
      product.category === '找奶茶' &&
      (Boolean(hit.freshMilkUpgrade) || explicitFreshMilkUpgrade(segment));
    if (isFreshMilkUpgrade) {
      specialRequests.push(freshMilkUpgradeRequest());
    }

    const item = {
      productId: product.id,
      name: isFreshMilkUpgrade
        ? freshMilkUpgradeDisplayName(product, hit.freshMilkUpgrade ? hit.matched : '')
        : product.name,
      milkUpgrade: isFreshMilkUpgrade,
      milkUpgradeBaseProductId: isFreshMilkUpgrade ? product.id : null,
      qty: quantityFromSegment(
        text,
        hit,
        segment
      ),
      size,
      sugar,
      ice,
      temp,
      requestedIce: ice,
      requestedTemp: temp,

      // 飲品本體價格
      price: Number(product.sizes?.[size] || 0),
      basePrice: Number(product.sizes?.[size] || 0),

      // V3.1 加料
      toppings,
      toppingsTotal: toppingsTotal(toppings),
      unitFinalPrice: 0,

      specialRequests,
      specialRequestsTotal:
        specialRequestsTotal(
          specialRequests
        ),

      issues: [],
    };

    item.issues = [
      ...(String(product.id).startsWith('UNMAPPED:')
        ? ['商品主檔未設定此品項及售價，請店員確認']
        : validateItem(item)),
      ...specialRequestIssues(
        specialRequests
      ),
    ];

    item.price =
      Number(product.sizes?.[item.size] || 0);
    item.basePrice = item.price;
    item.toppingsTotal =
      toppingsTotal(item.toppings);
    item.specialRequestsTotal =
      specialRequestsTotal(
        item.specialRequests
      );
    item.unitFinalPrice =
      item.basePrice +
      item.toppingsTotal +
      item.specialRequestsTotal;

    items.push(...expandCompactPerCupSpecs(item, segment));
  });

  // 未寫取餐方式，一律依店家設定預設自取；不因地址文字自行改成外送。
  let fulfillment = '自取';

  if (text.includes('自取')) {
    fulfillment = '自取';
  }

  if (
    text.includes('外送') ||
    text.includes('幫我送') ||
    text.includes('送到') ||
    text.includes('送達')
  ) {
    fulfillment = '外送';
  }

  const timeMatch = text.match(/(\d{1,2})[:：](\d{2})/);

  let time = timeMatch
    ? `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}`
    : '未指定';

  if (fulfillment === '自取' && time === '未指定') {
    time = '盡快（約5–10分鐘）';
  }

  if (fulfillment === '外送' && time === '未指定') {
    time = '做好就送';
  }

  return {
    raw,
    items,
    fulfillment,
    time,
    address:
      fulfillment === '外送'
        ? extractAddress(text)
        : '',
    phone:
      fulfillment === '外送'
        ? deliveryMeta.phone
        : '',
    contactName:
      fulfillment === '外送'
        ? deliveryMeta.contactName
        : '',
    deliveryNote:
      fulfillment === '外送'
        ? deliveryMeta.deliveryNote
        : '',
  };
}

function parseOrderMessage(raw) {
  return splitOrderBlocks(raw)
    .map(parseOrderBlock)
    .filter(draft => draft.items.length > 0);
}


// ==========================================
// LINE 草稿輸出
// ==========================================
function buildDraftReply(drafts) {
  const output = [
    '🧋 訂單整理',
    ''
  ];

  let hasAnyIssue = false;
  let itemNo = 1;

  drafts.forEach((draft, draftIndex) => {
    if (drafts.length > 1) {
      output.push(
        `【訂單 ${draftIndex + 1}】`
      );
    }

    draft.items.forEach(item => {
      const basePrice =
        Number(
          item.basePrice ??
          item.price ??
          0
        );

      const toppingTotal =
        Number(
          item.toppingsTotal ??
          toppingsTotal(
            item.toppings
          )
        );

      const requestTotal =
        Number(
          item.specialRequestsTotal ??
          specialRequestsTotal(
            item.specialRequests
          )
        );

      const unitFinalPrice =
        basePrice +
        toppingTotal +
        requestTotal;

      const itemSubtotal =
        unitFinalPrice *
        Number(item.qty || 0);

      output.push(
        `${itemNo}. ${item.name} ${item.size} ×${item.qty}　${String(item.productId).startsWith('UNMAPPED:') ? '⚠️ 待核價' : '$' + itemSubtotal}`
      );

      const specs = [];

      if (item.sugar) {
        specs.push(item.sugar);
      }

      if (
        item.temp &&
        item.temp !== '冷'
      ) {
        specs.push(item.temp);
      } else if (item.ice) {
        specs.push(item.ice);
      }

      if (specs.length) {
        output.push(
          `　${specs.join(' / ')}`
        );
      }

      for (
        const topping of item.toppings || []
      ) {
        const toppingSubtotal =
          Number(
            topping.unitPrice || 0
          ) *
          Number(
            topping.qty || 0
          );

        output.push(
          `　＋${topping.name}` +
          (
            Number(topping.qty || 0) > 1
              ? ` ×${topping.qty}`
              : ''
          ) +
          (
            toppingSubtotal > 0
              ? ` +$${toppingSubtotal}`
              : ''
          )
        );
      }

      for (
        const request of item.specialRequests || []
      ) {
        const subtotal =
          Number(
            request.unitPrice || 0
          ) *
          Number(
            request.qty || 0
          );

        output.push(
          `　＋${request.label}` +
          (
            subtotal > 0
              ? ` +$${subtotal}`
              : ''
          )
        );
      }

      if (
        Array.isArray(item.issues) &&
        item.issues.length > 0
      ) {
        hasAnyIssue = true;
        output.push(
          `　⚠️ ${item.issues.join('；')}`
        );
      }

      itemNo += 1;
    });

    if (
      draft.fulfillment === '未指定'
    ) {
      hasAnyIssue = true;
      output.push(
        '📍 ⚠️ 請補自取或外送'
      );
    } else if (
      draft.fulfillment === '外送'
    ) {
      output.push('📍 外送');

      if (draft.address) {
        output.push(
          `🏠 ${draft.address}`
        );
      } else {
        hasAnyIssue = true;
        output.push(
          draft.deliveryNote
          ? '🏠 ⚠️ 已記錄地點名稱，完整地址待人工確認'
          : '🏠 ⚠️ 請補外送地址'
        );
      }

      if (draft.deliveryNote) {
        output.push(
          `📝 ${draft.deliveryNote}`
        );
      }

      if (
        draft.contactName ||
        draft.phone
      ) {
        output.push(
          `☎️ ${[
            draft.contactName,
            draft.phone
          ].filter(Boolean).join(' ')}`
        );
      }
    } else {
      output.push('📍 自取');
    }

    if (
      draft.time &&
      draft.time !== '未指定'
    ) {
      output.push(
        `⏱ ${draft.time}`
      );
    }

    if (
      draftIndex <
      drafts.length - 1
    ) {
      output.push('');
    }
  });

  const summary =
    summarizeDrafts(drafts);

  const hasUnpricedProduct = drafts.some(draft =>
    draft.items.some(item => String(item.productId).startsWith('UNMAPPED:'))
  );
  output.push(
    hasUnpricedProduct
      ? `🥤 ${summary.drinkCount}杯　💰 已知小計 $${summary.finalTotal}（未含待核價品項）`
      : `🥤 ${summary.drinkCount}杯　💰 $${summary.finalTotal}`
  );

  if (
    summary.promotion.freeDrinkCount > 0
  ) {
    output.push(
      `🎁 買10送1 ×${summary.promotion.freeDrinkCount}，已折 $${summary.promotion.discountAmount}`
    );
  }

  if (
    summary.promotion.shouldRemindAddOne
  ) {
    output.push(
      '🎁 再加1杯可多享一次買10送1'
    );
  }

  if (hasAnyIssue) {
    output.push('');
    output.push(
      hasUnpricedProduct
        ? '⚠️ 有品項需店員核價，請勿依此金額直接製作或結帳。'
        : '⚠️ 請補齊上面標示的資料後重新傳送。'
    );
  }

  return output
    .join('\n')
    .slice(0, 4200);
}

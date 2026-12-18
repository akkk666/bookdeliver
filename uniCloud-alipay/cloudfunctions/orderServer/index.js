'use strict';
const db = uniCloud.database();
const dbCmd = db.command;
const orderCollection = db.collection('orders');
const bookCollection = db.collection('books');
const offerCollection = db.collection('offers');
const favoriteCollection = db.collection('favorites');
const messageCollection = db.collection('messages');
const userCollection = db.collection('users');
const cartCollection = db.collection('carts');

const PAY_LIMIT = 20 * 60 * 1000;
const CONFIRM_LIMIT = 12 * 60 * 60 * 1000;
const ACTIVE_ORDER_STATUS = ['待支付', '待确认', '已确认'];

// 写入一条站内消息。消息失败不影响订单主流程。
const addMessage = async (msg) => {
  if (!msg || !msg.user_id) return;
  try {
    await messageCollection.add({
      user_id: msg.user_id,
      type: msg.type || 'system',
      sub_type: msg.sub_type || '',
      title: msg.title || '',
      content: msg.content || '',
      order_id: msg.order_id || '',
      batch_id: msg.batch_id || '',
      book_id: msg.book_id || '',
      is_read: false,
      create_date: Date.now()
    });
  } catch (e) {
    console.error('写入消息失败', e);
  }
};

const markOrderMessageRead = async (userId, orderId, subType) => {
  if (!userId || !orderId || !subType) return;
  try {
    await messageCollection.where({
      user_id: userId,
      order_id: orderId,
      sub_type: subType,
      is_read: false
    }).update({ is_read: true });
  } catch (e) {
    // 消息集合尚未初始化时忽略
  }
};

const markBatchMessageRead = async (userId, batchId) => {
  if (!userId || !batchId) return;
  try {
    await messageCollection.where({
      user_id: userId,
      batch_id: batchId,
      sub_type: 'pay',
      is_read: false
    }).update({ is_read: true });
  } catch (e) {
    // 消息集合尚未初始化时忽略
  }
};

// 重新计算某本书的最低价和报价数，返回最新的聚合数据。
const refreshBookAgg = async (bookId) => {
  const offers = (await offerCollection
    .where({ book_id: bookId, status: '在售' })
    .get()).data;

  if (offers.length === 0) {
    const agg = { min_price: 0, offer_count: 0, cover: '' };
    await bookCollection.doc(bookId).update(agg);
    return agg;
  }

  let lowest = offers[0];
  for (const o of offers) {
    if (o.price < lowest.price) lowest = o;
  }

  const agg = {
    min_price: lowest.price,
    offer_count: offers.length,
    cover: lowest.cover || ''
  };
  await bookCollection.doc(bookId).update(agg);
  return agg;
};

// 给收藏了这本书的用户发报价变动消息。
const notifyFavoriteChange = async (bookId, title, oldAgg, newAgg, actorId, reason) => {
  const oldMin = Number(oldAgg && oldAgg.min_price ? oldAgg.min_price : 0);
  const oldCount = Number(oldAgg && oldAgg.offer_count ? oldAgg.offer_count : 0);
  const newMin = Number(newAgg && newAgg.min_price ? newAgg.min_price : 0);
  const newCount = Number(newAgg && newAgg.offer_count ? newAgg.offer_count : 0);

  if (oldMin === newMin && oldCount === newCount) return;

  let favorites = [];
  try {
    favorites = (await favoriteCollection.where({ book_id: bookId }).get()).data;
  } catch (e) {
    return;
  }

  const userIds = [];
  for (const f of favorites) {
    if (f.user_id && f.user_id !== actorId && userIds.indexOf(f.user_id) < 0) {
      userIds.push(f.user_id);
    }
  }
  if (userIds.length === 0) return;

  const bookTitle = title || '这本书';
  let content = '';
  if (newCount === 0) {
    content = '你收藏的书《' + bookTitle + '》目前暂无报价。';
  } else if (reason === 'new') {
    content = '你收藏的书《' + bookTitle + '》有新的报价，共 ' + newCount + ' 个报价，最低价 ¥' + newMin + '。';
  } else if (reason === 'sold') {
    content = '你收藏的书《' + bookTitle + '》有一本已售出，共 ' + newCount + ' 个报价，最低价 ¥' + newMin + '。';
  } else {
    content = '你收藏的书《' + bookTitle + '》报价有变动，共 ' + newCount + ' 个报价，最低价 ¥' + newMin + '。';
  }

  for (const userId of userIds) {
    await addMessage({
      user_id: userId,
      type: 'favorite',
      sub_type: 'price',
      title: '收藏的书籍有报价变动',
      content: content,
      book_id: bookId
    });
  }
};

// 下单后 20 分钟未支付、或卖家 12 小时未确认，都会在这里自动失效。
// 每次进入订单相关接口时先做一次惰性清理。
const expireOverdue = async () => {
  const now = Date.now();

  try {
    const unpaid = (await orderCollection.where({
      status: '待支付',
      pay_deadline: dbCmd.lt(now)
    }).get()).data;
    const expiredBatchBuyers = {};

    for (const order of unpaid) {
      const res = await orderCollection.where({
        _id: order._id,
        status: '待支付'
      }).update({
        status: '已失效',
        expired_reason: '支付超时',
        update_date: now,
        expire_date: now
      });
      if (res && res.updated === 0) continue;
      await markOrderMessageRead(order.buyer_id, order._id, 'pay');

      await addMessage({
        user_id: order.buyer_id,
        type: 'order',
        sub_type: 'expired',
        title: '订单已失效',
        content: '《' + order.book_title + '》的订单因超过 20 分钟未支付而失效。',
        order_id: order._id,
        book_id: order.book_id
      });
      await addMessage({
        user_id: order.seller_id,
        type: 'order',
        sub_type: 'expired',
        title: '订单已失效',
        content: '《' + order.book_title + '》的订单因买家超时未支付而失效。',
        order_id: order._id,
        book_id: order.book_id
      });
      if (order.batch_id) {
        expiredBatchBuyers[order.batch_id] = order.buyer_id;
      }
    }

    for (const batchId in expiredBatchBuyers) {
      const remaining = await orderCollection.where({
        batch_id: batchId,
        status: '待支付'
      }).count();
      if (remaining.total === 0) {
        await markBatchMessageRead(expiredBatchBuyers[batchId], batchId);
      }
    }
  } catch (e) {
    console.error('处理支付超时失败', e);
  }

  try {
    const unconfirmed = (await orderCollection.where({
      status: '待确认',
      confirm_deadline: dbCmd.lt(now)
    }).get()).data;

    for (const order of unconfirmed) {
      const patch = {
        status: '已失效',
        expired_reason: '卖家未在12小时内确认',
        update_date: now,
        expire_date: now
      };
      const wasPaid = order.paid === true || order.paid_date != null;
      if (wasPaid) {
        patch.refund_status = '已退款';
        patch.refund_amount = order.price || 0;
        patch.refund_date = now;
      }

      const res = await orderCollection.where({
        _id: order._id,
        status: '待确认'
      }).update(patch);
      if (res && res.updated === 0) continue;
      await markOrderMessageRead(order.seller_id, order._id, 'confirm');

      if (wasPaid) {
        await addMessage({
          user_id: order.buyer_id,
          type: 'order',
          sub_type: 'expired_refund',
          title: '订单已失效并退款',
          content: '《' + order.book_title + '》的订单因卖家未在 12 小时内确认而失效，款项已原路退回。',
          order_id: order._id,
          book_id: order.book_id
        });
      } else {
        await addMessage({
          user_id: order.buyer_id,
          type: 'order',
          sub_type: 'expired',
          title: '订单已失效',
          content: '《' + order.book_title + '》的订单因卖家未确认而失效。',
          order_id: order._id,
          book_id: order.book_id
        });
      }
      await addMessage({
        user_id: order.seller_id,
        type: 'order',
        sub_type: 'expired',
        title: '订单已失效',
        content: '《' + order.book_title + '》的订单因超过 12 小时未确认而失效。',
        order_id: order._id,
        book_id: order.book_id
      });
    }
  } catch (e) {
    console.error('处理卖家确认超时失败', e);
  }
};

const getActiveOrderBookMap = async (bookIds) => {
  const map = {};
  if (bookIds.length === 0) return map;
  const orders = (await orderCollection.where({
    book_id: dbCmd.in(bookIds),
    status: dbCmd.in(ACTIVE_ORDER_STATUS)
  }).get()).data;
  for (const order of orders) {
    map[order.book_id] = order;
  }
  return map;
};

const buildOrder = (offer, book, buyer, now, payDeadline, batchId, batchTotal, batchCount) => {
  return {
    offer_id: offer._id,
    book_id: offer.book_id,
    book_title: book ? book.title : '未知书名',
    price: offer.price,
    condition: offer.condition || '',
    buyer_id: buyer._id,
    buyer_name: buyer.nickname || buyer.account || '匿名用户',
    seller_id: offer.seller_id,
    seller_name: offer.seller_name || '卖家',
    status: '待支付',
    paid: false,
    pay_deadline: payDeadline,
    create_date: now,
    update_date: now,
    batch_id: batchId || '',
    batch_total: batchTotal || 0,
    batch_count: batchCount || 0
  };
};

const attachOrderAvatars = async (orders) => {
  if (!orders || orders.length === 0) return orders;
  const userIds = [];
  for (const order of orders) {
    if (order.buyer_id && userIds.indexOf(order.buyer_id) < 0) userIds.push(order.buyer_id);
    if (order.seller_id && userIds.indexOf(order.seller_id) < 0) userIds.push(order.seller_id);
  }
  if (userIds.length === 0) return orders;

  const users = (await userCollection
    .where({ _id: dbCmd.in(userIds) })
    .get()).data;
  const avatarMap = {};
  const nameMap = {};
  for (const user of users) {
    avatarMap[user._id] = user.avatar || '';
    nameMap[user._id] = user.nickname || user.account || '';
  }
  return orders.map(order => ({
    ...order,
    buyer_avatar: avatarMap[order.buyer_id] || '',
    seller_avatar: avatarMap[order.seller_id] || '',
    buyer_name: order.buyer_name || nameMap[order.buyer_id] || '',
    seller_name: order.seller_name || nameMap[order.seller_id] || ''
  }));
};

exports.main = async (event, context) => {
  const { action, data, id } = event;
  const payload = data || {};

  // 每个订单接口都先处理一次超时订单，保证页面读到的是最新状态。
  await expireOverdue();

  switch (action) {
    // 原来的单独下单：先进入待支付，20 分钟内付款。
    case 'create': {
      const offerId = payload.offer_id;
      const buyerId = payload.buyer_id;
      if (!offerId || !buyerId) return { code: 1, msg: '缺少下单参数' };

      const offer = (await offerCollection.doc(offerId).get()).data[0];
      if (!offer) return { code: 1, msg: '报价不存在' };
      if (offer.status !== '在售') return { code: 1, msg: '该报价已失效' };
      if (offer.seller_id === buyerId) return { code: 1, msg: '不能购买自己的书' };

      const buyer = (await userCollection.doc(buyerId).get()).data[0];
      if (!buyer) return { code: 1, msg: '请先登录' };

      const exist = await orderCollection.where({
        book_id: offer.book_id,
        status: dbCmd.in(ACTIVE_ORDER_STATUS)
      }).get();
      if (exist.data.length > 0) {
        return { code: 1, msg: '这本书已有待处理订单' };
      }

      const book = (await bookCollection.doc(offer.book_id).get()).data[0];
      const now = Date.now();
      const payDeadline = now + PAY_LIMIT;
      const addRes = await orderCollection.add(
        buildOrder(offer, book, buyer, now, payDeadline, '', 0, 0)
      );

      await addMessage({
        user_id: buyerId,
        type: 'order',
        sub_type: 'pay',
        title: '订单待支付',
        content: '《' + (book ? book.title : '这本书') + '》订单已创建，请在 20 分钟内完成支付。',
        order_id: addRes.id,
        book_id: offer.book_id
      });

      return {
        code: 0,
        msg: '下单成功，请在20分钟内支付',
        data: {
          order_id: addRes.id,
          pay_deadline: payDeadline,
          price: offer.price
        }
      };
    }

    // 购物车按报价下单：每条报价生成一笔待支付订单，共享 batch_id。
    case 'createCart': {
      const buyerId = payload.buyer_id;
      const rawIds = Array.isArray(payload.offer_ids) ? payload.offer_ids : [];
      if (!buyerId) return { code: 1, msg: '请先登录' };

      const buyer = (await userCollection.doc(buyerId).get()).data[0];
      if (!buyer) return { code: 1, msg: '请先登录' };

      const offerIds = [];
      for (const oid of rawIds) {
        if (oid && offerIds.indexOf(oid) < 0) offerIds.push(oid);
      }
      if (offerIds.length === 0) return { code: 1, msg: '购物车为空' };

      const offers = (await offerCollection.where({ _id: dbCmd.in(offerIds) }).get()).data;
      const offerMap = {};
      for (const offer of offers) offerMap[offer._id] = offer;

      const bookIds = [];
      const items = [];
      const bookSet = {};
      for (const offerId of offerIds) {
        const offer = offerMap[offerId];
        if (!offer) return { code: 1, msg: '购物车中有报价已不存在' };
        if (offer.status !== '在售') return { code: 1, msg: '购物车中有报价已失效' };
        if (offer.seller_id === buyerId) return { code: 1, msg: '不能购买自己的报价' };
        if (bookSet[offer.book_id]) return { code: 1, msg: '同一本书不能同时购买多个报价' };
        bookSet[offer.book_id] = true;
        if (bookIds.indexOf(offer.book_id) < 0) bookIds.push(offer.book_id);
        items.push(offer);
      }

      const books = (await bookCollection.where({ _id: dbCmd.in(bookIds) }).get()).data;
      const bookMap = {};
      for (const book of books) bookMap[book._id] = book;
      for (const offer of items) {
        if (!bookMap[offer.book_id]) return { code: 1, msg: '购物车中有书籍已不存在' };
      }

      const activeOrderMap = await getActiveOrderBookMap(bookIds);
      for (const offer of items) {
        if (activeOrderMap[offer.book_id]) {
          const book = bookMap[offer.book_id];
          return { code: 1, msg: '《' + (book ? book.title : '这本书') + '》已有进行中的订单' };
        }
      }

      let total = 0;
      for (const offer of items) {
        total += Number(offer.price || 0);
      }
      total = Math.round(total * 100) / 100;

      const now = Date.now();
      const payDeadline = now + PAY_LIMIT;
      const batchId = 'B' + now + '_' + Math.random().toString(36).slice(2, 8);
      const orderIds = [];
      try {
        for (const offer of items) {
          const book = bookMap[offer.book_id];
          const addRes = await orderCollection.add(
            buildOrder(offer, book, buyer, now, payDeadline, batchId, total, items.length)
          );
          orderIds.push(addRes.id);
        }
      } catch (e) {
        // 尽量清理已经写入的订单，避免产生半批订单。
        for (const oid of orderIds) {
          try {
            await orderCollection.doc(oid).remove();
          } catch (err) {
            console.error('清理半批订单失败', err);
          }
        }
        return { code: 1, msg: '创建订单失败，请重试' };
      }

      // 订单创建成功后，清掉购物车里已结算的报价。
      try {
        await cartCollection.where({
          user_id: buyerId,
          offer_id: dbCmd.in(offerIds)
        }).remove();
      } catch (e) {
        console.error('清理购物车失败', e);
      }

      await addMessage({
        user_id: buyerId,
        type: 'order',
        sub_type: 'pay',
        title: '购物车订单待支付',
        content: '你有 ' + items.length + ' 笔订单待支付，合计 ¥' + total + '，请在 20 分钟内完成支付。',
        batch_id: batchId
      });

      return {
        code: 0,
        msg: '下单成功，请在20分钟内支付',
        data: {
          batch_id: batchId,
          order_ids: orderIds,
          total: total,
          pay_deadline: payDeadline
        }
      };
    }

    // 单笔订单支付。当前项目没有接入真实支付渠道，这里按支付成功推进状态。
    case 'pay': {
      const buyerId = payload.operator_id;
      const order = (await orderCollection.doc(id).get()).data[0];
      if (!order) return { code: 1, msg: '订单不存在' };
      if (order.buyer_id !== buyerId) return { code: 1, msg: '只有买家能支付' };
      if (order.status !== '待支付') return { code: 1, msg: '当前状态不能支付' };
      if (order.pay_deadline && Date.now() > order.pay_deadline) {
        return { code: 1, msg: '订单已超过支付时限' };
      }

      const now = Date.now();
      const confirmDeadline = now + CONFIRM_LIMIT;
      const payRes = await orderCollection.where({ _id: order._id, status: '待支付' }).update({
        status: '待确认',
        paid: true,
        paid_date: now,
        confirm_deadline: confirmDeadline,
        update_date: now
      });
      if (payRes && payRes.updated === 0) {
        return { code: 1, msg: '订单状态已变化，请刷新后重试' };
      }

      await markOrderMessageRead(order.buyer_id, order._id, 'pay');
      await addMessage({
        user_id: order.seller_id,
        type: 'order',
        sub_type: 'confirm',
        title: '买家已付款，请确认订单',
        content: '《' + order.book_title + '》的买家已付款，请在 12 小时内确认订单。',
        order_id: order._id,
        book_id: order.book_id
      });

      return { code: 0, msg: '支付成功' };
    }

    // 购物车整批支付，把所有待支付的同批订单一起推进。
    case 'payBatch': {
      const batchId = payload.batch_id;
      const buyerId = payload.buyer_id;
      if (!batchId || !buyerId) return { code: 1, msg: '缺少支付参数' };

      const orders = (await orderCollection.where({
        batch_id: batchId,
        buyer_id: buyerId
      }).get()).data;
      if (orders.length === 0) return { code: 1, msg: '订单不存在' };

      const now = Date.now();
      let paidTotal = 0;
      let paidCount = 0;
      const paidIds = [];

      for (const order of orders) {
        if (order.status !== '待支付') continue;
        if (order.pay_deadline && now > order.pay_deadline) continue;

        const confirmDeadline = now + CONFIRM_LIMIT;
        const res = await orderCollection.where({
          _id: order._id,
          status: '待支付'
        }).update({
          status: '待确认',
          paid: true,
          paid_date: now,
          confirm_deadline: confirmDeadline,
          update_date: now
        });
        if (res && res.updated === 0) continue;

        paidTotal += Number(order.price || 0);
        paidCount++;
        paidIds.push(order._id);

        await addMessage({
          user_id: order.seller_id,
          type: 'order',
          sub_type: 'confirm',
          title: '买家已付款，请确认订单',
          content: '《' + order.book_title + '》的买家已付款，请在 12 小时内确认订单。',
          order_id: order._id,
          book_id: order.book_id
        });
      }

      if (paidCount === 0) return { code: 1, msg: '没有可支付的订单' };

      paidTotal = Math.round(paidTotal * 100) / 100;
      await markBatchMessageRead(buyerId, batchId);
      return {
        code: 0,
        msg: '支付成功',
        data: { paid_count: paidCount, paid_total: paidTotal, order_ids: paidIds }
      };
    }

    // 卖家确认订单。
    case 'confirm': {
      const order = (await orderCollection.doc(id).get()).data[0];
      if (!order) return { code: 1, msg: '订单不存在' };
      if (order.seller_id !== payload.operator_id) {
        return { code: 1, msg: '只有卖家能确认' };
      }
      if (order.status !== '待确认') {
        return { code: 1, msg: '当前状态不能确认' };
      }
      if (order.confirm_deadline && Date.now() > order.confirm_deadline) {
        return { code: 1, msg: '订单已超过确认时限' };
      }

      const now = Date.now();
      const confirmRes = await orderCollection.where({
        _id: order._id,
        status: '待确认'
      }).update({
        status: '已确认',
        confirmed_date: now,
        update_date: now
      });
      if (confirmRes && confirmRes.updated === 0) {
        return { code: 1, msg: '订单状态已变化，请刷新后重试' };
      }
      await markOrderMessageRead(order.seller_id, order._id, 'confirm');
      await addMessage({
        user_id: order.buyer_id,
        type: 'order',
        sub_type: 'finish',
        title: '卖家已确认订单',
        content: '《' + order.book_title + '》的卖家已确认订单，请确认收货。',
        order_id: order._id,
        book_id: order.book_id
      });
      return { code: 0, msg: '确认成功' };
    }

    // 买家确认收货：订单完成，报价标记已售，并刷新书目聚合价格。
    case 'finish': {
      const order = (await orderCollection.doc(id).get()).data[0];
      if (!order) return { code: 1, msg: '订单不存在' };
      if (order.buyer_id !== payload.operator_id) {
        return { code: 1, msg: '只有买家能确认收货' };
      }
      if (order.status !== '已确认') {
        return { code: 1, msg: '当前状态不能完成' };
      }

      const oldBook = (await bookCollection.doc(order.book_id).get()).data[0] || {};
      const now = Date.now();
      const transaction = await db.startTransaction();
      try {
        await transaction.collection('orders').doc(order._id).update({
          status: '已完成',
          finish_date: now,
          update_date: now
        });
        await transaction.collection('offers').doc(order.offer_id).update({
          status: '已售',
          update_date: now
        });
        await transaction.commit();
      } catch (e) {
        await transaction.rollback();
        return { code: 1, msg: '操作失败，请重试' };
      }

      try {
        const newAgg = await refreshBookAgg(order.book_id);
        await notifyFavoriteChange(
          order.book_id,
          oldBook.title || order.book_title,
          { min_price: oldBook.min_price, offer_count: oldBook.offer_count },
          newAgg,
          order.seller_id,
          'sold'
        );
      } catch (e) {
        console.error('刷新书目报价聚合失败', e);
      }

      await markOrderMessageRead(order.buyer_id, order._id, 'finish');
      await addMessage({
        user_id: order.seller_id,
        type: 'order',
        sub_type: 'finished',
        title: '交易完成',
        content: '《' + order.book_title + '》的买家已确认收货，交易完成。',
        order_id: order._id,
        book_id: order.book_id
      });
      return { code: 0, msg: '交易完成' };
    }

    case 'detail': {
      const order = (await orderCollection.doc(id).get()).data[0];
      if (!order) return { code: 1, msg: '订单不存在' };
      if (order.buyer_id !== payload.operator_id && order.seller_id !== payload.operator_id) {
        return { code: 1, msg: '无权查看' };
      }
      const list = await attachOrderAvatars([order]);
      return { code: 0, data: list[0] };
    }

    // 买卖双方都可以取消未完成订单；已付款会记录退款。
    case 'cancel': {
      const order = (await orderCollection.doc(id).get()).data[0];
      if (!order) return { code: 1, msg: '订单不存在' };
      if (order.status === '已完成' || order.status === '已取消' || order.status === '已失效' || order.status === '已售') {
        return { code: 1, msg: '当前状态不能取消' };
      }
      if (order.buyer_id !== payload.operator_id && order.seller_id !== payload.operator_id) {
        return { code: 1, msg: '无权取消' };
      }

      const now = Date.now();
      const patch = {
        status: '已取消',
        cancel_date: now,
        update_date: now
      };
      const wasPaid = order.paid === true || order.paid_date != null;
      if (wasPaid) {
        patch.refund_status = '已退款';
        patch.refund_amount = order.price || 0;
        patch.refund_date = now;
      }
      const cancelRes = await orderCollection.where({
        _id: order._id,
        status: dbCmd.in(['待支付', '待确认', '已确认'])
      }).update(patch);
      if (cancelRes && cancelRes.updated === 0) {
        return { code: 1, msg: '订单状态已变化，请刷新后重试' };
      }
      await markOrderMessageRead(order.buyer_id, order._id, 'pay');
      await markOrderMessageRead(order.seller_id, order._id, 'confirm');

      if (order.batch_id) {
        const remaining = await orderCollection.where({
          batch_id: order.batch_id,
          status: '待支付'
        }).count();
        if (remaining.total === 0) {
          await markBatchMessageRead(order.buyer_id, order.batch_id);
        }
      }

      if (order.buyer_id !== payload.operator_id) {
        await addMessage({
          user_id: order.buyer_id,
          type: 'order',
          sub_type: 'cancelled',
          title: '订单已取消',
          content: wasPaid
            ? '《' + order.book_title + '》的订单已被卖家取消，款项已原路退回。'
            : '《' + order.book_title + '》的订单已被卖家取消。',
          order_id: order._id,
          book_id: order.book_id
        });
      }
      if (order.seller_id !== payload.operator_id) {
        await addMessage({
          user_id: order.seller_id,
          type: 'order',
          sub_type: 'cancelled',
          title: '订单已取消',
          content: wasPaid
            ? '《' + order.book_title + '》的订单已被买家取消，款项将原路退回买家。'
            : '《' + order.book_title + '》的订单已被买家取消。',
          order_id: order._id,
          book_id: order.book_id
        });
      }
      return { code: 0, msg: '已取消' };
    }

    case 'myBuys': {
      if (!payload.user_id) return { code: 0, data: [] };
      const orders = (await orderCollection
        .where({ buyer_id: payload.user_id })
        .orderBy('create_date', 'desc')
        .get()).data;
      return { code: 0, data: await attachOrderAvatars(orders) };
    }

    case 'mySells': {
      if (!payload.user_id) return { code: 0, data: [] };
      const orders = (await orderCollection
        .where({ seller_id: payload.user_id })
        .orderBy('create_date', 'desc')
        .get()).data;
      return { code: 0, data: await attachOrderAvatars(orders) };
    }

    // 给消息页提供当前需要买家/卖家处理的订单。
    case 'reminders': {
      const userId = payload.user_id;
      if (!userId) return { code: 0, data: [] };

      const buyOrders = (await orderCollection.where({
        buyer_id: userId,
        status: dbCmd.in(['待支付', '已确认'])
      }).get()).data;
      const sellOrders = (await orderCollection.where({
        seller_id: userId,
        status: '待确认'
      }).get()).data;

      const list = [];
      for (const order of buyOrders) {
        if (order.status === '待支付') {
          list.push({
            order_id: order._id,
            book_title: order.book_title,
            price: order.price,
            status: order.status,
            role: 'buyer',
            action: 'pay',
            deadline: order.pay_deadline || 0,
            batch_id: order.batch_id || ''
          });
        } else if (order.status === '已确认') {
          list.push({
            order_id: order._id,
            book_title: order.book_title,
            price: order.price,
            status: order.status,
            role: 'buyer',
            action: 'finish',
            deadline: 0,
            batch_id: order.batch_id || ''
          });
        }
      }
      for (const order of sellOrders) {
        list.push({
          order_id: order._id,
          book_title: order.book_title,
          price: order.price,
          status: order.status,
          role: 'seller',
          action: 'confirm',
          deadline: order.confirm_deadline || 0,
          batch_id: order.batch_id || ''
        });
      }

      list.sort((a, b) => {
        const da = a.deadline || 9999999999999;
        const dbb = b.deadline || 9999999999999;
        return da - dbb;
      });
      return { code: 0, data: list };
    }

    // 供消息服务调用，主动触发一次超时处理。
    case 'expire': {
      return { code: 0, msg: '已处理' };
    }

    default:
      return { code: 1, msg: '未知操作' };
  }
};

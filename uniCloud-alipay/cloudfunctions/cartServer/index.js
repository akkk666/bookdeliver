'use strict';
const db = uniCloud.database();
const dbCmd = db.command;
const cartCollection = db.collection('carts');
const offerCollection = db.collection('offers');
const bookCollection = db.collection('books');
const orderCollection = db.collection('orders');

const ACTIVE_ORDER_STATUS = ['待支付', '待确认', '已确认'];

// 找出这些书里哪些已经有进行中的订单（与下单时的防重复规则保持一致）。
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

exports.main = async (event, context) => {
  const { action, data } = event;
  const payload = data || {};

  switch (action) {
    // 按报价加入购物车。同一本书只保留一个报价，避免和现有“同一本书只能有一笔进行中订单”冲突。
    case 'add': {
      const user_id = payload.user_id;
      const offer_id = payload.offer_id;
      if (!user_id || !offer_id) return { code: 1, msg: '缺少参数' };

      const offer = (await offerCollection.doc(offer_id).get()).data[0];
      if (!offer) return { code: 1, msg: '报价不存在' };
      if (offer.status !== '在售') return { code: 1, msg: '该报价已失效' };
      if (offer.seller_id === user_id) return { code: 1, msg: '不能购买自己的书' };

      const sameOffer = await cartCollection.where({
        user_id: user_id,
        offer_id: offer_id
      }).get();
      if (sameOffer.data.length > 0) {
        return { code: 0, msg: '已经在购物车里了', data: { added: false } };
      }

      const sameBook = await cartCollection.where({
        user_id: user_id,
        book_id: offer.book_id
      }).get();
      if (sameBook.data.length > 0 && sameBook.data[0].offer_id !== offer_id) {
        return { code: 1, msg: '这本书的另一个报价已在购物车，请先移除' };
      }

      await cartCollection.add({
        user_id: user_id,
        offer_id: offer_id,
        book_id: offer.book_id,
        create_date: Date.now()
      });
      return { code: 0, msg: '已加入购物车', data: { added: true } };
    }

    case 'remove': {
      const user_id = payload.user_id;
      const offer_id = payload.offer_id;
      if (!user_id) return { code: 1, msg: '请先登录' };
      if (offer_id) {
        await cartCollection.where({ user_id: user_id, offer_id: offer_id }).remove();
      } else if (payload.cart_id) {
        await cartCollection.where({ _id: payload.cart_id, user_id: user_id }).remove();
      } else {
        return { code: 1, msg: '缺少报价参数' };
      }
      return { code: 0, msg: '已移除' };
    }

    case 'clear': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 1, msg: '请先登录' };
      await cartCollection.where({ user_id: user_id }).remove();
      return { code: 0, msg: '已清空' };
    }

    case 'count': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 0, data: { count: 0 } };
      try {
        const res = await cartCollection.where({ user_id: user_id }).count();
        return { code: 0, data: { count: res.total } };
      } catch (e) {
        console.error('统计购物车失败', e);
        return { code: 0, data: { count: 0 } };
      }
    }

    case 'list': {
      const user_id = payload.user_id;
      if (!user_id) return { code: 0, data: { items: [], total: 0 } };

      const carts = (await cartCollection
        .where({ user_id: user_id })
        .orderBy('create_date', 'desc')
        .get()).data;
      if (carts.length === 0) {
        return { code: 0, data: { items: [], total: 0 } };
      }

      const offerIds = carts.map(c => c.offer_id);
      const offers = (await offerCollection
        .where({ _id: dbCmd.in(offerIds) })
        .get()).data;
      const offerMap = {};
      for (const offer of offers) offerMap[offer._id] = offer;

      const bookIds = [];
      for (const cart of carts) {
        if (cart.book_id && bookIds.indexOf(cart.book_id) < 0) bookIds.push(cart.book_id);
      }
      for (const offer of offers) {
        if (offer.book_id && bookIds.indexOf(offer.book_id) < 0) bookIds.push(offer.book_id);
      }

      const books = (await bookCollection.where({ _id: dbCmd.in(bookIds) }).get()).data;
      const bookMap = {};
      for (const book of books) bookMap[book._id] = book;

      const activeOrderMap = await getActiveOrderBookMap(bookIds);

      const items = [];
      let total = 0;
      for (const cart of carts) {
        const offer = offerMap[cart.offer_id];
        if (!offer) {
          items.push({
            cart_id: cart._id,
            offer_id: cart.offer_id,
            book_id: cart.book_id || '',
            book_title: '报价已失效',
            seller_name: '',
            condition: '',
            cover: '',
            price: 0,
            available: false,
            reason: '该报价已失效'
          });
          continue;
        }

        const book = bookMap[offer.book_id] || bookMap[cart.book_id] || null;
        let available = true;
        let reason = '';
        if (offer.status !== '在售') {
          available = false;
          reason = '该报价已失效';
        } else if (offer.seller_id === user_id) {
          available = false;
          reason = '不能购买自己的报价';
        } else if (activeOrderMap[offer.book_id]) {
          available = false;
          reason = '这本书已有进行中的订单';
        }

        if (available) total += Number(offer.price || 0);

        items.push({
          cart_id: cart._id,
          offer_id: offer._id,
          book_id: offer.book_id,
          book_title: book ? book.title : '未知书名',
          author: book ? (book.author || '') : '',
          seller_name: offer.seller_name || '卖家',
          condition: offer.condition || '',
          cover: offer.cover || (book ? (book.cover || '') : ''),
          price: offer.price,
          available: available,
          reason: reason,
          create_date: cart.create_date
        });
      }

      return { code: 0, data: { items: items, total: Math.round(total * 100) / 100 } };
    }

    default:
      return { code: 1, msg: '未知操作' };
  }
};

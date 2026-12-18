 'use strict';

const db = uniCloud.database();
const bookCollection = db.collection('books');
const offerCollection = db.collection('offers');

const API_URL = 'https://api.deepseek.com/chat/completions';
const API_KEY = process.env.DEEPSEEK_KEY || '请替换为你的Key';
const SYSTEM_PROMPT = '你是“书递”校园二手书平台的 AI 助手。用户询问找书、某本书、价格、库存、分类时，你必须先调用 search_books 工具查询平台数据库，再根据工具返回的真实数据回答。不要编造平台中不存在的书、价格、卖家或库存。工具没有查询到结果时，要明确告诉用户暂时没有找到。回答简洁、友好，使用中文，使用纯文本，不要使用 **、# 等 Markdown 标记。';

const SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'search_books',
    description: '按书名、作者、ISBN、分类或最高价格查询平台数据库中的二手书和当前在售报价。用户找书、问某本书、比价时必须调用。',
    parameters: {
      type: 'object',
      properties: {
        keyword: {
          type: 'string',
          description: '书名、作者或 ISBN 关键词'
        },
        category: {
          type: 'string',
          enum: ['教材', '考研', '四六级', '课外', '其他'],
          description: '图书分类'
        },
        maxPrice: {
          type: 'number',
          description: '可接受的最高价格，单位元'
        }
      },
      required: []
    }
  }
};

const searchBooks = async (args) => {
  const keyword = String((args && args.keyword) || '').trim().toLowerCase();
  const category = String((args && args.category) || '').trim();
  const maxPrice = Number((args && args.maxPrice) || 0);

  const books = (await bookCollection.limit(100).get()).data;

  const matchBook = (book, words) => {
    const title = String(book.title || '').toLowerCase();
    const author = String(book.author || '').toLowerCase();
    const isbn = String(book.isbn || '');
    for (const word of words) {
      if (!word) continue;
      if (title.includes(word) || author.includes(word) || isbn.includes(word)) return true;
      if (title.length >= 2 && word.includes(title)) return true;
    }
    return false;
  };

  let matched = books;
  if (keyword) {
    matched = matched.filter(b => matchBook(b, [keyword]));
    if (matched.length === 0) {
      const parts = keyword.split(/[\s,，。；;？?！!]+/).filter(p => p.length >= 2);
      if (parts.length > 1) {
        matched = books.filter(b => matchBook(b, parts));
      }
    }
  }

  if (category) {
    matched = matched.filter(b => b.category === category);
  }
  if (maxPrice > 0) {
    matched = matched.filter(b => Number(b.min_price || 0) > 0 && Number(b.min_price) <= maxPrice);
  }

  matched.sort((a, b) => {
    const countDiff = Number(b.offer_count || 0) - Number(a.offer_count || 0);
    if (countDiff !== 0) return countDiff;
    return Number(a.min_price || 0) - Number(b.min_price || 0);
  });

  const top = matched.slice(0, 8);
  const results = [];
  for (const book of top) {
    const offers = (await offerCollection
      .where({ book_id: book._id, status: '在售' })
      .orderBy('price', 'asc')
      .limit(3)
      .get()).data;

    results.push({
      book_id: book._id,
      title: book.title || '',
      author: book.author || '',
      category: book.category || '',
      min_price: book.min_price || 0,
      offer_count: book.offer_count || 0,
      isbn: book.isbn || 0,
      offers: offers.map(o => ({
        offer_id: o._id,
        price: o.price,
        condition: o.condition || '',
        seller_name: o.seller_name || ''
      }))
    });
  }

  return {
    total: matched.length,
    results: results
  };
};

const requestAI = async (messages, withTools) => {
  const body = {
    model: 'deepseek-chat',
    messages: messages,
    temperature: 0.4,
    stream: false
  };
  if (withTools) {
    body.tools = [SEARCH_TOOL];
    body.tool_choice = 'auto';
  }

  const res = await uniCloud.httpclient.request(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + API_KEY
    },
    data: body,
    dataType: 'json',
    timeout: 45000
  });

  if (res.status !== 200 || !res.data || !res.data.choices || res.data.choices.length === 0) {
    const err = new Error('AI 接口返回异常 ' + res.status);
    err.status = res.status;
    throw err;
  }
  return res.data.choices[0].message;
};

exports.main = async (event, context) => {
  const { action, data } = event;
  const payload = data || {};

  if (action && action !== 'chat') {
    return { code: 1, msg: '未知操作' };
  }

  const history = Array.isArray(payload.messages) ? payload.messages : [];
  const safeMessages = [];
  for (const msg of history) {
    if (!msg || typeof msg.content !== 'string') continue;
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const content = msg.content.trim();
    if (!content) continue;
    safeMessages.push({
      role: msg.role,
      content: content.slice(0, 4000)
    });
  }

  if (safeMessages.length === 0) {
    return { code: 1, msg: '请输入问题' };
  }

  const messages = [{ role: 'system', content: SYSTEM_PROMPT }].concat(safeMessages.slice(-20));

  try {
    let finalContent = '';
    for (let round = 0; round < 3; round++) {
      const message = await requestAI(messages, true);
      if (message.tool_calls && message.tool_calls.length > 0) {
        messages.push(message);
        for (const toolCall of message.tool_calls) {
          let args = {};
          try {
            args = JSON.parse(toolCall.function.arguments || '{}');
          } catch (e) {
            args = {};
          }
          let result = { error: '未知工具' };
          if (toolCall.function && toolCall.function.name === 'search_books') {
            try {
              result = await searchBooks(args);
            } catch (e) {
              console.error('AI 查询书籍失败', e);
              result = { error: '查询书籍失败' };
            }
          }
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify(result)
          });
        }
        continue;
      }

      finalContent = message.content || '';
      break;
    }

    if (!finalContent) {
      const message = await requestAI(messages, false);
      finalContent = message.content || '';
    }

    if (!finalContent) {
      return { code: 1, msg: 'AI 没有返回内容，请稍后重试' };
    }
    return { code: 0, data: { content: finalContent } };
  } catch (e) {
    console.error('AI 请求失败', e && e.message, e && e.status);
    if (e && e.status === 401) {
      return { code: 1, msg: 'AI 服务鉴权失败，请检查云函数中的 API Key' };
    }
    return { code: 1, msg: 'AI 服务请求失败，请稍后重试' };
  }
};

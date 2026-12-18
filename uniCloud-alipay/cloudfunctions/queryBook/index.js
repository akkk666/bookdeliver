'use strict';
const db =uniCloud.database();
const collection=db.collection('book_store');

exports.main = async (event, context) => {
	//event为客户端上传的参数
	const{action,data,id}=event;
	
	switch(action){
		case 'add':
			return{code:0,data:await collection.add(data)};
		case 'query':
			return{code:0,data:(await collection.where(data||{}).get()).data};
		case 'update':
			return{code:0,data:await collection.doc(id).update(data)};
		case 'remove':
			return{code:0,data:await collection.doc(id).remove()};
		default:
			return{code:1,msg:'未知操作'};
		}
	
};

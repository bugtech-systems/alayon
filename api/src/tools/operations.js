'use strict';

import { q, tx } from '../db.js';
import { id } from '../utils/ids.js';

const now = () => Date.now();
const json = (value) => JSON.stringify(value ?? {});
const active = (table, extra = '') => `FROM ${table} WHERE deleted_at IS NULL ${extra}`;
const parseDay = (value, fallback) => {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? ms : fallback;
};
const boundedLimit = (value, fallback = 50) => Math.min(Math.max(Number(value) || fallback, 1), 200);

/* Operational tools shared by the admin dashboard, staff console, and peddler
 * assistant. They intentionally return stable envelopes and never hard-delete
 * business records. */
export default ({ register }) => {
  register({
    name: 'customer.search', description: 'Search active customers by name, phone, or email.', mutating: false,
    args: { query: 'string', limit: 'integer' }, required_args: ['query'],
    async handler({ args = {} }) {
      const term = String(args.query || '').trim(); if (!term) return { ok: false, message: 'query is required.' };
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const rows = await q(`SELECT c.id,c.first_name,c.last_name,c.phone,c.email,c.status,c.is_subscribed,
        (SELECT COUNT(*) FROM orders o WHERE o.customer_id=c.id AND o.deleted_at IS NULL)::int order_count
        FROM customers c WHERE c.deleted_at IS NULL AND (c.phone ILIKE $1 OR c.email ILIKE $1 OR
        concat_ws(' ',c.first_name,c.last_name) ILIKE $1) ORDER BY c.updated_at DESC LIMIT $2`, [`%${term}%`, limit]);
      return { ok: true, message: `${rows.length} customer(s) found.`, data: { rows } };
    },
  });

  register({
    name: 'customer.profile', description: 'Get a complete customer profile including addresses, water preferences, balances, and recent history.', mutating: false,
    args: { customer_id: 'string' }, required_args: ['customer_id'],
    async handler({ args = {} }) {
      if (!args.customer_id) return { ok: false, message: 'customer_id is required.' };
      const c = (await q(`SELECT * ${active('customers','AND id=$1')}`, [args.customer_id]))[0];
      if (!c) return { ok: false, message: 'Customer not found.' };
      const [addresses, profile, orders, payments] = await Promise.all([
        q(`SELECT * ${active('addresses','AND customer_id=$1')} ORDER BY is_default DESC,updated_at DESC`, [c.id]),
        q(`SELECT * ${active('customer_water_profiles','AND customer_id=$1')} ORDER BY updated_at DESC LIMIT 1`, [c.id]),
        q(`SELECT id,order_number,status,total_amount,order_quantity,retrieved_cans,delivery_date,estimated_delivery_time,order_date ${active('orders','AND customer_id=$1')} ORDER BY order_date DESC LIMIT 20`, [c.id]),
        q(`SELECT id,order_id,amount,payment_method,payment_date,reference_number,status ${active('payments','AND customer_id=$1')} ORDER BY payment_date DESC LIMIT 20`, [c.id]),
      ]);
      return { ok: true, message: 'Customer profile ready.', data: { customer: c, addresses, water_profile: profile[0] || null, orders, payments } };
    },
  });

  register({
    name: 'customer.create', description: 'Create an active customer record with optional contact details.', mutating: true,
    args: { first_name: 'string', last_name: 'string', phone: 'phone', email: 'email', note: 'string' }, required_args: ['first_name','phone'],
    async handler({ args = {} }) {
      const first = String(args.first_name || '').trim(); const last = String(args.last_name || '').trim(); const phone = String(args.phone || '').trim();
      if (!first || !phone) return { ok: false, message: 'first_name and phone are required.' };
      const t = now(); const customerId = id('cus');
      const rows = await q(`INSERT INTO customers (id,first_name,last_name,phone,email,note,status,is_subscribed,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,'active',0,$7,$7) RETURNING id,first_name,last_name,phone,email,note,status,is_subscribed,created_at,updated_at`, [customerId, first, last || null, phone, args.email || null, args.note || null, t]);
      return { ok: true, message: 'Customer created.', data: rows[0] };
    },
  });

  register({
    name: 'customer.update', description: 'Update editable customer details without deleting history.', mutating: true,
    args: { customer_id: 'string', first_name: 'string', last_name: 'string', phone: 'phone', email: 'email', note: 'string', status: 'string', is_subscribed: 'boolean' }, required_args: ['customer_id'],
    async handler({ args = {} }) {
      if (!args.customer_id) return { ok: false, message: 'customer_id is required.' };
      const t = now(); const rows = await q(`UPDATE customers SET first_name=COALESCE($1,first_name),last_name=COALESCE($2,last_name),phone=COALESCE($3,phone),email=COALESCE($4,email),note=COALESCE($5,note),status=COALESCE($6,status),is_subscribed=COALESCE($7,is_subscribed),updated_at=$8 WHERE id=$9 AND deleted_at IS NULL RETURNING id,first_name,last_name,phone,email,note,status,is_subscribed,updated_at`, [args.first_name || null,args.last_name || null,args.phone || null,args.email || null,args.note || null,args.status || null,args.is_subscribed == null ? null : (args.is_subscribed ? 1 : 0),t,args.customer_id]);
      return rows[0] ? { ok: true, message: 'Customer updated.', data: rows[0] } : { ok: false, message: 'Customer not found.' };
    },
  });

  register({
    name: 'customer.address.save', description: 'Add or update a customer delivery address.', mutating: true,
    args: { customer_id: 'string', address_id: 'string', label: 'string', address: 'string', landmark: 'string', municipality: 'string', barangay: 'string', latitude: 'number', longitude: 'number', is_default: 'boolean' }, required_args: ['customer_id','address','municipality','barangay'],
    async handler({ args = {} }) {
      if (!args.customer_id || !args.address || !args.municipality || !args.barangay) return { ok: false, message: 'customer_id, address, municipality, and barangay are required.' };
      const t = now(); const addressId = args.address_id || id('addr');
      const rows = await tx(async (client) => {
        if (args.is_default) await client.query(`UPDATE addresses SET is_default=0,updated_at=$1 WHERE customer_id=$2 AND deleted_at IS NULL`, [t,args.customer_id]);
        return (await client.query(`INSERT INTO addresses (id,customer_id,label,address,landmark,municipality,barangay,latitude,longitude,is_default,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) ON CONFLICT (id) DO UPDATE SET label=EXCLUDED.label,address=EXCLUDED.address,landmark=EXCLUDED.landmark,municipality=EXCLUDED.municipality,barangay=EXCLUDED.barangay,latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,is_default=EXCLUDED.is_default,updated_at=EXCLUDED.updated_at RETURNING *`, [addressId,args.customer_id,args.label||null,args.address,args.landmark||null,args.municipality,args.barangay,args.latitude ?? null,args.longitude ?? null,args.is_default ? 1 : 0,t])).rows[0];
      });
      return { ok: true, message: 'Delivery address saved.', data: rows };
    },
  });

  register({
    name: 'product.inquiry', description: 'Search available products, prices, and current stock for customer inquiries.', mutating: false,
    args: { query: 'string', product_id: 'string' }, required_args: [],
    async handler({ args = {} }) {
      const params = []; const filters = [`p.deleted_at IS NULL`];
      if (args.product_id) { params.push(args.product_id); filters.push(`p.id=$${params.length}`); }
      if (args.query) { params.push(`%${String(args.query).trim()}%`); filters.push(`(p.name ILIKE $${params.length} OR p.description ILIKE $${params.length})`); }
      const rows = await q(`SELECT p.id,p.name,p.description,p.price,p.is_jug_product,p.jug_capacity_liters,COALESCE(SUM(i.refilled_jugs-i.reserved_jugs),0)::int available_stock FROM products p LEFT JOIN inventory i ON i.product_id=p.id AND i.deleted_at IS NULL WHERE ${filters.join(' AND ')} GROUP BY p.id ORDER BY p.name`, params);
      return { ok: true, message: `${rows.length} product(s) available.`, data: { rows } };
    },
  });

  register({
    name: 'water_profile.get', description: 'Get a customer water profile and reorder preferences.', mutating: false,
    args: { customer_id: 'string' }, required_args: ['customer_id'],
    async handler({ args = {} }) {
      if (!args.customer_id) return { ok: false, message: 'customer_id is required.' };
      const rows = await q(`SELECT * ${active('customer_water_profiles','AND customer_id=$1')} ORDER BY updated_at DESC LIMIT 1`, [args.customer_id]);
      return { ok: true, message: rows[0] ? 'Water profile found.' : 'No water profile configured.', data: rows[0] || null };
    },
  });

  register({
    name: 'water_profile.update', description: 'Create or update customer water consumption and auto-reorder preferences.', mutating: true,
    args: { customer_id: 'string', credit_limit: 'number', consumption_per_day: 'number', preferred_container_type: 'string', preferred_delivery_day: 'string', auto_reorder: 'boolean', reorder_threshold_percent: 'number', default_stocking_level: 'integer', custom_price: 'number' }, required_args: ['customer_id'],
    async handler({ args = {} }) {
      if (!args.customer_id) return { ok: false, message: 'customer_id is required.' };
      const t=now(); const profileId=id('cwp');
      const rows=await tx(async (client) => {
        const existing=(await client.query(`SELECT id FROM customer_water_profiles WHERE customer_id=$1 AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1`,[args.customer_id])).rows[0];
        if(existing) return (await client.query(`UPDATE customer_water_profiles SET credit_limit=COALESCE($1,credit_limit),consumption_per_day=COALESCE($2,consumption_per_day),preferred_container_type=COALESCE($3,preferred_container_type),preferred_delivery_day=COALESCE($4,preferred_delivery_day),auto_reorder=COALESCE($5,auto_reorder),reorder_threshold_percent=COALESCE($6,reorder_threshold_percent),default_stocking_level=COALESCE($7,default_stocking_level),custom_price=COALESCE($8,custom_price),updated_at=$9 WHERE id=$10 RETURNING *`,[args.credit_limit ?? null,args.consumption_per_day ?? null,args.preferred_container_type || null,args.preferred_delivery_day || null,args.auto_reorder == null ? null : (args.auto_reorder ? 1 : 0),args.reorder_threshold_percent ?? null,args.default_stocking_level ?? null,args.custom_price ?? null,t,existing.id])).rows[0];
        return (await client.query(`INSERT INTO customer_water_profiles (id,customer_id,credit_limit,consumption_per_day,preferred_container_type,preferred_delivery_day,auto_reorder,reorder_threshold_percent,default_stocking_level,custom_price,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING *`,[profileId,args.customer_id,args.credit_limit ?? null,args.consumption_per_day ?? null,args.preferred_container_type || null,args.preferred_delivery_day || null,args.auto_reorder ? 1 : 0,args.reorder_threshold_percent ?? null,args.default_stocking_level ?? null,args.custom_price ?? null,t])).rows[0];
      });
      return { ok:true,message:'Water profile saved.',data:rows };
    },
  });

  register({
    name: 'order.history', description: 'Return paginated order history with item and delivery details for a customer.', mutating: false,
    args: { customer_id: 'string', status: 'string', limit: 'integer', offset: 'integer' }, required_args: ['customer_id'],
    async handler({ args = {} }) {
      if (!args.customer_id) return { ok: false, message: 'customer_id is required.' }; const limit=boundedLimit(args.limit); const offset=Math.max(Number(args.offset)||0,0); const params=[args.customer_id]; let filter='';
      if(args.status){params.push(args.status);filter=` AND o.status=$${params.length}`;} params.push(limit,offset);
      const rows=await q(`SELECT o.id,o.order_number,o.status,o.total_amount,o.order_quantity,o.retrieved_cans,o.delivery_date,o.estimated_delivery_time,o.order_date,o.completed_at,o.notes,COALESCE(json_agg(json_build_object('product_id',oi.product_id,'quantity',oi.quantity,'unit_price',oi.unit_price,'total_price',oi.total_price) ORDER BY oi.created_at) FILTER (WHERE oi.id IS NOT NULL),'[]'::json) items FROM orders o LEFT JOIN order_items oi ON oi.order_id=o.id AND oi.deleted_at IS NULL WHERE o.deleted_at IS NULL AND o.customer_id=$1${filter} GROUP BY o.id ORDER BY o.order_date DESC LIMIT $${params.length-1} OFFSET $${params.length}`,params);
      return {ok:true,message:`${rows.length} order(s) returned.`,data:{rows,limit,offset}};
    },
  });

  register({
    name: 'payment.history', description: 'Return payment history and totals for a customer or order.', mutating: false,
    args: { customer_id: 'string', order_id: 'string', status: 'string', limit: 'integer' }, required_args: [],
    async handler({ args = {} }) {
      if(!args.customer_id && !args.order_id) return {ok:false,message:'customer_id or order_id is required.'}; const params=[]; const filters=['p.deleted_at IS NULL'];
      if(args.customer_id){params.push(args.customer_id);filters.push(`p.customer_id=$${params.length}`);} if(args.order_id){params.push(args.order_id);filters.push(`p.order_id=$${params.length}`);} if(args.status){params.push(args.status);filters.push(`p.status=$${params.length}`);} params.push(boundedLimit(args.limit));
      const rows=await q(`SELECT p.id,p.customer_id,p.order_id,p.amount,p.payment_method,p.payment_date,p.reference_number,p.status FROM payments p WHERE ${filters.join(' AND ')} ORDER BY p.payment_date DESC LIMIT $${params.length}`,params); const total=rows.reduce((sum,r)=>sum+Number(r.amount||0),0);
      return {ok:true,message:`${rows.length} payment(s) returned totaling PHP ${total.toFixed(2)}.`,data:{rows,total_amount_php:Number(total.toFixed(2))}};
    },
  });

  register({
    name: 'inventory.snapshot', description: 'Show current stock, reserved stock, and reorder status per product.', mutating: false,
    args: { product_id: 'string' }, required_args: [],
    async handler({ args = {} }) {
      const params=[]; let filter=''; if(args.product_id){params.push(args.product_id);filter=` AND p.id=$1`;}
      const rows=await q(`SELECT p.id product_id,p.name,COALESCE(SUM(i.refilled_jugs),0)::int refilled_jugs,COALESCE(SUM(i.empty_jugs),0)::int empty_jugs,COALESCE(SUM(i.reserved_jugs),0)::int reserved_jugs,COALESCE(SUM(i.refilled_jugs-i.reserved_jugs),0)::int available_jugs,MIN(i.reorder_point) reorder_point FROM products p LEFT JOIN inventory i ON i.product_id=p.id AND i.deleted_at IS NULL WHERE p.deleted_at IS NULL${filter} GROUP BY p.id,p.name ORDER BY p.name`,params);
      return {ok:true,message:'Inventory snapshot ready.',data:{rows}};
    },
  });

  register({
    name: 'inventory.adjust', description: 'Adjust product inventory and preserve the adjustment reason.', mutating: true,
    args: { product_id: 'string', refilled_delta: 'integer', empty_delta: 'integer', note: 'string', actor_id: 'string' }, required_args: ['product_id'],
    async handler({ args = {} }) {
      const refill=Number(args.refilled_delta)||0; const empty=Number(args.empty_delta)||0; if(!args.product_id || (!refill&&!empty)) return {ok:false,message:'product_id and a non-zero inventory delta are required.'}; const t=now();
      const result=await tx(async(client)=>{ const row=(await client.query(`SELECT id FROM inventory WHERE product_id=$1 AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1`,[args.product_id])).rows[0]; let updated;
        if(row) updated=(await client.query(`UPDATE inventory SET refilled_jugs=GREATEST(0,COALESCE(refilled_jugs,0)+$1),empty_jugs=GREATEST(0,COALESCE(empty_jugs,0)+$2),updated_at=$3 WHERE id=$4 RETURNING *`,[refill,empty,t,row.id])).rows[0];
        else updated=(await client.query(`INSERT INTO inventory (id,product_id,refilled_jugs,empty_jugs,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$5) RETURNING *`,[id('inv'),args.product_id,Math.max(0,refill),Math.max(0,empty),t])).rows[0];
        await client.query(`INSERT INTO jug_movements (id,type,qty,product_id,note,actor_id,metadata,created_at,updated_at) VALUES ($1,'adjustment',$2,$3,$4,$5,$6::jsonb,$7,$7)`,[id('jug'),Math.abs(refill)+Math.abs(empty),args.product_id,args.note||null,args.actor_id||null,json({refilled_delta:refill,empty_delta:empty}),t]); return updated; });
      return {ok:true,message:'Inventory adjusted.',data:result};
    },
  });

  register({
    name: 'jug_movement.history', description: 'List jug movements by customer, order, product, type, or date window.', mutating: false,
    args: { customer_id: 'string', order_id: 'string', product_id: 'string', type: 'string', from: 'string', to: 'string', limit: 'integer' }, required_args: [],
    async handler({ args = {} }) {
      const params=[]; const filters=['jm.deleted_at IS NULL']; const add=(value,sql)=>{if(value){params.push(value);filters.push(sql.replace('?',`$${params.length}`));}}; add(args.customer_id,'jm.customer_id=?'); add(args.order_id,'jm.order_id=?'); add(args.product_id,'jm.product_id=?'); add(args.type,'jm.type=?'); const from=parseDay(args.from,0),to=parseDay(args.to,now()+86400000); if(args.from){params.push(from);filters.push(`jm.created_at >= $${params.length}`);} if(args.to){params.push(to);filters.push(`jm.created_at < $${params.length}`);} params.push(boundedLimit(args.limit)); const rows=await q(`SELECT jm.* FROM jug_movements jm WHERE ${filters.join(' AND ')} ORDER BY jm.created_at DESC LIMIT $${params.length}`,params); return {ok:true,message:`${rows.length} jug movement(s) returned.`,data:{rows}};
    },
  });

  register({
    name: 'order.create', description: 'Create a customer order and its first jug movement atomically.', mutating: true,
    args: { customer_id: 'string', product_id: 'string', quantity: 'integer', delivery_date: 'string', address_id: 'string', notes: 'string' }, required_args: ['product_id','quantity'],
    async handler({ args = {}, customer }) {
      const customerId = args.customer_id || customer?.id; const qty = Number(args.quantity);
      if (!customerId || !args.product_id || !Number.isInteger(qty) || qty < 1) return { ok: false, message: 'customer_id, product_id, and a positive quantity are required.' };
      const t = now(); const orderId = id('ord'); const orderNumber = `ALW-${new Date(t).toISOString().slice(0,10).replaceAll('-','')}-${orderId.slice(-6).toUpperCase()}`;
      const out = await tx(async (client) => {
        const p = (await client.query(`SELECT id,price FROM products WHERE id=$1 AND deleted_at IS NULL`, [args.product_id])).rows[0];
        if (!p) throw new Error('Product not found.');
        const total = Number(p.price) * qty;
        await client.query(`INSERT INTO orders (id,customer_id,address_id,order_number,order_date,status,total_amount,order_quantity,delivery_date,notes,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7,$8,$9,$5,$5)`, [orderId,customerId,args.address_id||null,orderNumber,t,total,qty,args.delivery_date?Date.parse(args.delivery_date):null,args.notes||null]);
        await client.query(`INSERT INTO order_items (id,order_id,product_id,quantity,unit_price,total_price,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`, [id('item'),orderId,p.id,qty,p.price,total,t]);
        return { order_id: orderId, order_number: orderNumber, total_amount: total, quantity: qty };
      });
      return { ok: true, message: `Order ${out.order_number} created.`, data: out };
    },
  });

  register({ name: 'order.update_status', description: 'Update an order status and completion timestamp.', mutating: true, args: { order_id: 'string', status: 'string', rider_id: 'string', estimated_delivery_time: 'string' }, required_args: ['order_id','status'], async handler({ args = {} }) {
    const allowed = ['pending','confirmed','preparing','out_for_delivery','delivered','completed','cancelled']; if (!args.order_id || !allowed.includes(args.status)) return { ok:false,message:`order_id and status (${allowed.join(', ')}) are required.` };
    const rows = await q(`UPDATE orders SET status=$1,rider_id=COALESCE($2,rider_id),estimated_delivery_time=COALESCE($3,estimated_delivery_time),completed_at=CASE WHEN $1 IN ('delivered','completed') THEN $4 ELSE completed_at END,updated_at=$4 WHERE id=$5 AND deleted_at IS NULL RETURNING id,order_number,status,rider_id,delivery_date,completed_at`, [args.status,args.rider_id||null,args.estimated_delivery_time||null,now(),args.order_id]);
    return rows[0]?{ok:true,message:'Order status updated.',data:rows[0]}:{ok:false,message:'Order not found.'};
  }});

  register({ name: 'payment.record', description: 'Record a customer payment against an order or customer account.', mutating: true, args: { customer_id:'string', contact_number:'phone', order_id:'string', amount:'number', payment_method:'string', method:'string', reference_number:'string', reference:'string' }, required_args: ['amount'], async handler({ args = {} }) {
    let customerId=args.customer_id; if(!customerId && args.contact_number) customerId=(await q(`SELECT id FROM customers WHERE phone=$1 AND deleted_at IS NULL LIMIT 1`,[args.contact_number]))[0]?.id;
    const amount=Number(args.amount); const paymentMethod=args.payment_method||args.method||'cash'; if(!customerId||!Number.isFinite(amount)||amount<=0) return {ok:false,message:'customer_id or contact_number and a positive amount are required.'};
    const t=now(), paymentId=id('pay'); const rows=await q(`INSERT INTO payments (id,customer_id,order_id,amount,payment_method,payment_date,reference_number,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'completed',$6,$6) RETURNING id,customer_id,order_id,amount,payment_method,payment_date,reference_number,status`,[paymentId,customerId,args.order_id||null,amount,paymentMethod,t,args.reference_number||args.reference||null]);
    return {ok:true,message:'Payment recorded.',data:rows[0]};
  }});

  register({ name:'schedule.deliveries', description:'List delivery schedule for a date window, optionally assigned to a rider.', mutating:false, args:{from:'string',to:'string',rider_id:'string',status:'string'}, async handler({args={}}){
    const from=Date.parse(args.from||new Date().toISOString().slice(0,10)); const to=Date.parse(args.to||args.from||new Date().toISOString().slice(0,10))+86400000; if(!Number.isFinite(from)||!Number.isFinite(to)) return {ok:false,message:'Use valid from/to dates.'};
    const params=[from,to]; let filter=''; if(args.rider_id){params.push(args.rider_id);filter+=` AND o.rider_id=$${params.length}`;} if(args.status){params.push(args.status);filter+=` AND o.status=$${params.length}`;}
    const rows=await q(`SELECT o.id,o.order_number,o.status,o.delivery_date,o.estimated_delivery_time,o.rider_id,o.order_quantity,o.total_amount,concat_ws(' ',c.first_name,c.last_name) customer_name,c.phone,a.address,a.barangay FROM orders o JOIN customers c ON c.id=o.customer_id LEFT JOIN addresses a ON a.id=o.address_id WHERE o.deleted_at IS NULL AND o.delivery_date >= $1 AND o.delivery_date < $2${filter} ORDER BY o.delivery_date`,params);
    return {ok:true,message:`${rows.length} delivery(ies) scheduled.`,data:{from,to,rows}};
  }});

  register({ name:'jug_movement.record', description:'Record a jug movement (delivered, returned, damaged, or adjustment).', mutating:true, args:{type:'string',qty:'integer',product_id:'string',customer_id:'string',order_id:'string',note:'string',actor_id:'string'}, async handler({args={}}){
    const types=['delivered','returned','damaged','adjustment']; const qty=Number(args.qty); if(!types.includes(args.type)||!Number.isInteger(qty)||qty<=0) return {ok:false,message:`type must be one of ${types.join(', ')} and qty must be positive.`}; const t=now(); const rows=await q(`INSERT INTO jug_movements (id,type,qty,product_id,customer_id,order_id,note,actor_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) RETURNING *`,[id('jug'),args.type,qty,args.product_id||null,args.customer_id||null,args.order_id||null,args.note||null,args.actor_id||null,t]); return {ok:true,message:'Jug movement recorded.',data:rows[0]};
  }});

  register({ name:'report.operations.dashboard', description:'Admin/staff dashboard totals for customers, orders, payments, deliveries, and jug movements.', mutating:false, args:{from:'string',to:'string'}, async handler({args={}}){
    const from=Date.parse(args.from||new Date(Date.now()-30*86400000).toISOString().slice(0,10)); const to=Date.parse(args.to||new Date().toISOString().slice(0,10))+86400000; if(!Number.isFinite(from)||!Number.isFinite(to)) return {ok:false,message:'Use valid from/to dates.'};
    const [customers,orders,payments,movements]=await Promise.all([q(`SELECT COUNT(*)::int count FROM customers WHERE deleted_at IS NULL AND created_at >= $1 AND created_at < $2`,[from,to]),q(`SELECT status,COUNT(*)::int count,COALESCE(SUM(total_amount),0)::numeric amount FROM orders WHERE deleted_at IS NULL AND order_date >= $1 AND order_date < $2 GROUP BY status`,[from,to]),q(`SELECT COUNT(*)::int count,COALESCE(SUM(amount),0)::numeric amount FROM payments WHERE deleted_at IS NULL AND status='completed' AND payment_date >= $1 AND payment_date < $2`,[from,to]),q(`SELECT type,COALESCE(SUM(qty),0)::int qty FROM jug_movements WHERE deleted_at IS NULL AND created_at >= $1 AND created_at < $2 GROUP BY type`,[from,to])]); return {ok:true,message:'Operations dashboard ready.',data:{range:{from,to},customers:customers[0],orders,payments:payments[0],jug_movements:movements}};
  }});
};

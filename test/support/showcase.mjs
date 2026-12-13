/** A reproducible synthetic walkthrough for a fresh local installation. */
export function seedShowcase(service) {
  const admin=service.authenticate('admin@demo.local','Demo-2026!');
  const companyId='demo-company';
  const financialDate=new Date().toISOString().slice(0,10);
  const sale=service.command(admin,companyId,'document.post',{kind:'sale',number:'DEMO-SAT-001',partyId:'demo-customer',date:financialDate,dueDate:financialDate,lines:[{description:'Sentetik danışmanlık hizmeti',quantity:'1.000',unitPrice:'1000.0000',taxRate:'20.00'}]},'showcase-sale-v1');
  const purchase=service.command(admin,companyId,'document.post',{kind:'purchase',number:'DEMO-AL-001',partyId:'demo-supplier',date:financialDate,dueDate:financialDate,lines:[{description:'Sentetik hizmet gideri',quantity:'1.000',unitPrice:'500.0000',taxRate:'20.00'}]},'showcase-purchase-v1');
  service.command(admin,companyId,'payment.post',{documentId:sale.id,cashAccountId:'demo-bank',date:financialDate,amount:'400.00',number:'DEMO-TAH-001'},'showcase-receipt-v1');
  service.command(admin,companyId,'payment.post',{documentId:purchase.id,cashAccountId:'demo-bank',date:financialDate,amount:'250.00',number:'DEMO-ODE-001'},'showcase-payment-v1');
  const reconciliations=[
    {kind:'party',targetId:'demo-customer',declaredBalance:'790.00',confirm:false,key:'customer'},
    {kind:'party',targetId:'demo-supplier',declaredBalance:'-350.00',confirm:true,key:'supplier'},
    {kind:'cash',targetId:'demo-bank',declaredBalance:'20150.00',confirm:true,key:'bank'},
  ];
  for(const example of reconciliations){
    const preview=service.read(admin,companyId,'reconciliation-preview',{kind:example.kind,targetId:example.targetId,asOf:financialDate});
    const record=service.command(admin,companyId,'reconciliation.create',{kind:example.kind,targetId:example.targetId,asOf:financialDate,declaredBalance:example.declaredBalance,expectedSnapshot:preview.sourceDigest,reason:'Sentetik demo beyanı; gerçek karşı taraf onayı değildir.'},`showcase-reconciliation-${example.key}-v070`);
    if(example.confirm)service.command(admin,companyId,'reconciliation.confirm',{id:record.id,expectedSnapshot:record.sourceDigest,reason:'Sentetik kaynak ile beyanın tutarı eşleştirildi.'},`showcase-reconciliation-${example.key}-confirm-v070`);
  }
  return service.read(admin,companyId,'overview');
}

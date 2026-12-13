import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import JSZip from 'jszip';
import validator from './validate-intake.cjs';

const pptx='application/vnd.openxmlformats-officedocument.presentationml.presentation';
const presentation='http://schemas.openxmlformats.org/presentationml/2006/main';
const office='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packaging='http://schemas.openxmlformats.org/package/2006/';
const slidePath='ppt/slides/slide1.xml';
const main='ppt/presentation.xml';
const rels='ppt/_rels/presentation.xml.rels';
const types='[Content_Types].xml';
function relationships(type,target) {
  return '<Relationships xmlns="'+packaging+'relationships"><Relationship Id="rId1" Type="'+office+'/'+type+'" Target="'+target+'"/></Relationships>';
}
async function deck(edit=()=>{}) {
  const parts={
    [types]:'<Types xmlns="'+packaging+'content-types">'+
      '<Override PartName="/'+main+'" ContentType="'+pptx+'.main+xml"/>'+
      '<Override PartName="/'+slidePath+'" ContentType="'+pptx.replace(/presentation$/,'slide')+'+xml"/></Types>',
    '_rels/.rels':relationships('officeDocument',main),
    [main]:'<p:presentation xmlns:p="'+presentation+'" xmlns:r="'+office+'">'+
      '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    [rels]:relationships('slide','slides/slide1.xml'),
    [slidePath]:'<p:sld xmlns:p="'+presentation+'"><p:cSld><p:spTree/></p:cSld></p:sld>',
  };
  edit(parts);
  const archive=new JSZip();
  for(const [name,body] of Object.entries(parts))archive.file(name,body);
  return archive.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
}
test('plain text and Markdown accept multilingual UTF-8 and explicit nonempty pages',async()=>{
  for(const mime of ['text/plain','text/markdown']){
    await validator.validate(Buffer.from('\ufeff# تقرير\t2026\r\n\fSecond page\n'),mime);
    for(const value of ['', '\uFEFF \n', '\fpage','page\f','page\f \r\n\fnext',
      'x\0y','x\vy','x\u007fy','\u0080','x\u202ey','x\u2066y','x\ufffdy',
      'Header\n%PDF-1.7', Buffer.from([0xff,0xfe]), Buffer.from([0xc0,0x80])]){
      await assert.rejects(validator.validate(Buffer.from(value),mime));
    }
    await assert.rejects(validator.validate(await deck(),mime));
  }
  await assert.rejects(validator.validate(Buffer.from('plain text'),'text/html'));
});
test('PPTX requires consistent presentation, slide and relationship parts',async()=>{
  await validator.validate(await deck(),pptx);
  for(const edit of [
    p=>delete p[slidePath],
    p=>delete p['_rels/.rels'],
    p=>delete p[rels],
    p=>p[main]=p[main].replace('rId1','rId2'),
    p=>p[main]=p[main].replace('sldIdLst','badList').replace('sldIdLst','badList'),
    p=>p[slidePath]='<wrong/>',
    p=>p[slidePath]='<!DOCTYPE sld>'+p[slidePath],
    p=>p[types]=p[types].replace('presentation.main','presentation.macroEnabled.main'),
    p=>p[rels]=relationships('slide','../ppt/slides/slide1.xml'),
    p=>p['ppt/slides/_rels/slide1.xml.rels']=relationships('image','https://invalid.example/image'),
    p=>p['ppt/slides/_rels/slide1.xml.rels']=relationships('image','a.png').replace('Target=', 'TargetMode="External" Target='),
    p=>p['ppt/vbaProject.bin']='blocked',
    p=>p['ppt/embeddings/embedded.bin']='blocked',
    p=>p['ppt/slides/slide2.xml']=p[slidePath],
  ])await assert.rejects(validator.validate(await deck(edit),pptx),String(edit));
  await assert.rejects(validator.validate((await deck()).subarray(0,-1),pptx));
  await assert.rejects(validator.validate(await deck(),'application/vnd.openxmlformats-officedocument.wordprocessingml.document'));
});
test('isolated parser emits the success marker only for accepted content',async()=>{
  const parser=fileURLToPath(new URL('./validate-intake.cjs',import.meta.url));
  for(const [mime,input,accepted] of [[pptx,await deck(),true],['text/plain','text',true],
    ['text/markdown','# عنوان',true],[pptx,'not a presentation',false],['text/plain','\x00',false]]){
    const result=spawnSync(process.execPath,['--max-old-space-size=384',parser,mime],
      {env:{SystemRoot:process.env.SystemRoot},windowsHide:true,input,encoding:'utf8',timeout:10000});
    assert.equal(result.status,accepted?0:1,result.stderr);
    assert.equal(result.stdout,accepted?'F07_FORMAT_VALID\n':'');
  }
});
test('XLSX and PDF validation still accepts native files and rejects malformed input',async()=>{
  const {default:XLSX}=await import('xlsx');
  const {jsPDF}=await import('jspdf');
  const workbook=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook,XLSX.utils.aoa_to_sheet([['Example']]),'Sheet1');
  const sheet='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  await validator.validate(XLSX.write(workbook,{type:'buffer',bookType:'xlsx'}),sheet);
  await assert.rejects(validator.validate(await deck(),sheet));
  const pdf=new jsPDF();
  pdf.text('Example',10,10);
  await validator.validate(Buffer.from(pdf.output('arraybuffer')),'application/pdf');
  await assert.rejects(validator.validate(Buffer.from('%PDF-not-a-document'),'application/pdf'));
});

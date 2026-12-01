import {output} from 'velaros';
import {modules,materials} from 'velaros:system';
const usage=await modules.describe({module:'velaros:system',exports: ['materials'],template:true});
output(usage.template,{type:'code'});
output(await materials.list({kind:'notes'}));
